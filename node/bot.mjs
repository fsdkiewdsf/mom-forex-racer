// Live forex trading bot starter for predicted-forex-week-01 (Node 22+, stdlib only).
// Runs on your own machine/server across the five forex trading days, tagging every order
// with client_order_id "mf1.<commit8>.<n>" for repo-to-tape attribution.
//
// Uses real predicted.gg OpenAPI endpoints only: GET /v1/account, GET /v1/positions,
// and POST /v1/orders (with required asset_class="fx" and time_in_force="gtc").
// Prices come from Kraken's public API, with no key, unless you set PRICE_FEED_URL,
// REFERENCE_PRICES or REFERENCE_PRICE: predicted.gg sends no market prices.
//
// Required environment variables (never commit keys):
//   PREDICTED_API_URL or CT_API_URL  Base URL of the predicted.gg API (default "https://api.predicted.gg")
//   CT_API_KEY                       API key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional environment variables:
//   TRADE_SYMBOLS                    Comma-separated symbols (default "EUR-USD.KRAKEN,GBP-USD.KRAKEN,AUD-USD.KRAKEN,USD-CAD.KRAKEN")
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}" placeholder)
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Seconds between strategy ticks (default "60": 12 prices take 11 minutes)
//   MAX_POSITION_FRAC                Max equity fraction per symbol (default "0.08", hard-capped at 0.10)
//   MAX_GROSS_FRAC                   Max total long notional as equity fraction (default "0.25")
//   MAX_ORDER_FRAC                   Max equity fraction per single order (default "0.04", steps in)
//   MIN_ORDER_INTERVAL_SEC           Minimum seconds between orders per symbol (default "300")
//   STOP_LOSS_FRAC                   Exit if price falls this fraction from entry/peak (default "0.004")
//   MAX_DRAWDOWN_FRAC                Halt new entries below this drawdown from peak equity (default "0.02")
//   DRY_RUN                          Set to "1" to log intended orders without POSTing (CT_API_KEY optional)
//   ONCE                             Set to "1" to run a single evaluation cycle and exit

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'fx';
const TIME_IN_FORCE = 'gtc';
// Decimals of an order's quantity, in the base currency. The pairs take finer steps (qty_increment in GET /v1/instruments).
const QTY_DECIMALS = 2;
// How far the fast average must sit from the slow one, as a fraction, before the bot acts.
const SIGNAL_THRESHOLD = 0.0005;
// Skip new entries when 1-minute return volatility is this high: MPPM(gamma=10) punishes variance hard.
const MAX_ENTRY_VOL = 0.0015;
// Holiday closure for this race: Thu 2026-12-31 17:00 NY through Sun 2027-01-03 17:00 NY.
const HOLIDAY_CLOSE_START = Date.parse('2026-12-31T22:00:00Z'); // 17:00 EST
const HOLIDAY_CLOSE_END = Date.parse('2027-01-03T22:00:00Z'); // 17:00 EST

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Your own price for `symbol`, from PRICE_FEED_URL, REFERENCE_PRICES or REFERENCE_PRICE. */
async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/** The public price source: the middle of Kraken's best ask and bid for every pair, in one call. */
async function fetchPublicPrices(symbols) {
  const pairs = symbols.filter((s) => /^[A-Z]{3}-[A-Z]{3}\.KRAKEN$/.test(s)).map((s) => s.slice(0, 7));
  const prices = new Map();
  if (pairs.length === 0) return prices;
  // assetVersion=1 has Kraken answer under a pair's plain name, EUR/USD; without it EUR-USD comes back as ZEURZUSD.
  const query = pairs.map((p) => p.replace('-', '')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error(`Kraken: ${(doc.error ?? []).join(', ') || 'no result'}`);
  for (const pair of pairs) {
    const ticker = doc.result[pair.replace('-', '/')];
    const ask = Number(ticker?.a?.[0]);
    const bid = Number(ticker?.b?.[0]);
    if (ask > 0 && bid > 0) prices.set(`${pair}.KRAKEN`, (ask + bid) / 2);
  }
  return prices;
}

/** Simple short-vs-long moving-average momentum signal with conservative risk sizing for MPPM(gamma=10); null until it has 12 prices. */
function computeSignal(closes) {
  // Trend filter: needs 24 prices, fast(6) must clear slow(24) by the threshold AND
  // the last price must sit on the same side of the slow average (no counter-trend longs).
  if (closes.length < 24) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-6));
  const slow = mean(closes.slice(-24));
  const last = closes[closes.length - 1];
  const diff = (fast - slow) / slow;
  if (diff > SIGNAL_THRESHOLD && last > slow) return 1;
  if (diff < -SIGNAL_THRESHOLD && last < slow) return -1;
  return 0;
}

/** Stdev of recent 1-step log returns; Infinity when there is too little data. */
function recentVol(closes) {
  if (closes.length < 13) return Infinity;
  const rets = [];
  for (let i = closes.length - 12; i < closes.length; i += 1) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

/**
 * Why the fx market is closed right now, or null when orders may be placed.
 * Daily rollover pause 16:55-17:15 New York, the New Year / weekend closure
 * (2026-12-31 17:00 NY to 2027-01-03 17:00 NY), and ordinary weekends.
 */
function marketClosedReason(now = new Date()) {
  const t = now.getTime();
  if (t >= HOLIDAY_CLOSE_START && t < HOLIDAY_CLOSE_END) return 'New Year/weekend closure (Dec 31 17:00 NY - Jan 3 17:00 NY)';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map((x) => [x.type, x.value]),
  );
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) return 'daily rollover pause 16:55-17:15 NY';
  if (parts.weekday === 'Sat') return 'weekend';
  if (parts.weekday === 'Sun' && mins < 17 * 60) return 'weekend (opens Sun 17:00 NY)';
  if (parts.weekday === 'Fri' && mins >= 17 * 60) return 'weekend (closed Fri 17:00 NY)';
  return null;
}

/** What one unit of a pair is worth in US dollars: its price when it is quoted in USD (EUR-USD), one dollar when USD is its base (USD-CAD). */
function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no US dollar side: convert its value to US dollars before sizing it`);
}

/** A quantity rounded down to QTY_DECIMALS, as the decimal string an order takes. */
function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function step(state) {
  // Dry-run without a key: synthetic flat account so the strategy can be exercised offline.
  const [account, posList] = state.apiKey
    ? await Promise.all([
        apiJson(state.baseUrl, state.apiKey, '/v1/account'),
        apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
      ])
    : [{ equity: Number(process.env.DRY_RUN_EQUITY) || 10000 }, { items: [] }];
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
      },
    ]),
  );

  const { symbols } = state;
  // Drawdown circuit breaker: once equity is MAX_DRAWDOWN_FRAC below its peak,
  // no new longs (exits/stops still run) — protects the MPPM variance penalty.
  state.peakEquity = Math.max(state.peakEquity ?? 0, equity);
  const drawdownHalt = equity < state.peakEquity * (1 - state.maxDrawdownFrac);
  if (drawdownHalt) console.log(`[${new Date().toISOString()}] drawdown halt: equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)}`);
  const closedReason = marketClosedReason();
  if (closedReason) console.log(`[${new Date().toISOString()}] market closed (${closedReason}): warming history, no orders`);
  let grossValue = 0; // running estimate of total long notional, for the gross cap
  let publicPrices = null;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    let price;
    let why = 'no price';
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      why = `price feed failed (${err.message})`;
    }
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: ${why}`);
      continue;
    }

    // After three missed cycles the earlier prices are stale: the 12 are gathered again.
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 48) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    const unitValue = unitValueUsd(symbol, price);
    const currentValue = pos.qty * unitValue;
    grossValue += Math.max(0, currentValue);

    // Stop-loss / trailing exit: track entry and peak price per open position.
    let stopExit = false;
    if (pos.qty > 0) {
      const track = state.entry.get(symbol) ?? { entry: price, peak: price };
      track.peak = Math.max(track.peak, price);
      state.entry.set(symbol, track);
      if (price <= track.entry * (1 - state.stopLossFrac) || price <= track.peak * (1 - state.stopLossFrac)) {
        stopExit = true;
        console.log(`[${new Date().toISOString()}] ${symbol} stop-loss: price=${price} entry=${track.entry} peak=${track.peak}`);
      }
    } else {
      state.entry.delete(symbol);
    }

    let signal = computeSignal(hist);
    if (signal === null && !stopExit) continue; // Just started: hold what is open until there is a signal.
    if (stopExit) signal = -1;
    // Volatility gate: no fresh longs into a jumpy tape (exits still allowed).
    const vol = recentVol(hist);
    if (signal > 0 && pos.qty <= 0 && (vol > MAX_ENTRY_VOL || drawdownHalt)) continue;
    // Volatility-scaled sizing: full size only in a calm tape, scaled down to 40% as vol rises.
    const volScale = Number.isFinite(vol) && vol > 0 ? Math.min(1, Math.max(0.4, 0.0004 / vol)) : 0.4;
    const targetNotional = signal > 0 ? equity * state.maxPosFrac * volScale : 0;
    let deltaNotional = targetNotional - currentValue;
    if (Math.abs(deltaNotional) < equity * 0.005) continue;
    if (closedReason) continue; // never order into rollover / closure
    // Order spacing per symbol (stop-loss exits bypass: risk first).
    const lastOrderAt = state.lastOrderAt.get(symbol) ?? 0;
    if (!stopExit && Date.now() - lastOrderAt < state.minOrderIntervalSec * 1000) continue;
    if (deltaNotional > 0) {
      // Step in gradually and respect the gross cap across all pairs.
      const grossRoom = equity * state.maxGrossFrac - grossValue;
      deltaNotional = Math.min(deltaNotional, equity * state.maxOrderFrac, grossRoom);
      if (deltaNotional < equity * 0.005) continue;
    }

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (deltaNotional > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = targetNotional === 0 ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(deltaNotional) / unitValue));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    state.lastOrderAt.set(symbol, Date.now());
    if (deltaNotional > 0) grossValue += deltaNotional;
    if (state.dryRun) {
      console.log(`[${new Date().toISOString()}] DRY_RUN would POST /v1/orders ${JSON.stringify(orderRequest)}`);
      continue;
    }
    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      // Refused: the market is closed, say, or the pair has left the list. The other pairs still get their turn.
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = dryRun ? (process.env.CT_API_KEY?.trim() || '') : requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'EUR-USD.KRAKEN,GBP-USD.KRAKEN,AUD-USD.KRAKEN,USD-CAD.KRAKEN')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const symbol of symbols) unitValueUsd(symbol, 1);
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  // Hard cap: a single pair never exceeds 10% of equity, whatever the env says.
  const maxPosFrac = Math.min(0.10, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.08')));
  const maxGrossFrac = Math.min(0.40, Math.max(maxPosFrac, Number(process.env.MAX_GROSS_FRAC ?? '0.25')));
  const maxOrderFrac = Math.min(maxPosFrac, Math.max(0.005, Number(process.env.MAX_ORDER_FRAC ?? '0.04')));
  // Floor of 300s enforces the documented >=5 minutes between orders per pair.
  const minOrderIntervalSec = Math.max(300, Number(process.env.MIN_ORDER_INTERVAL_SEC) || 300);
  const stopLossFrac = Math.min(0.02, Math.max(0.001, Number(process.env.STOP_LOSS_FRAC ?? '0.004')));
  const maxDrawdownFrac = Math.min(0.10, Math.max(0.005, Number(process.env.MAX_DRAWDOWN_FRAC ?? '0.02')));
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  // Whatever you set wins: the public source is read only when none of the three is there.
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    maxGrossFrac,
    maxOrderFrac,
    minOrderIntervalSec,
    stopLossFrac,
    maxDrawdownFrac,
    peakEquity: 0,
    dryRun,
    lastOrderAt: new Map(),
    entry: new Map(),
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    // Starts at the clock, so a restarted bot never reuses a client_order_id (predicted.gg refuses a reused one).
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
  };
  console.log(`[${new Date().toISOString()}] Starting predicted-forex-week-01 bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',')}, commit8=${commit8}, maxPosFrac=${maxPosFrac}, maxGrossFrac=${maxGrossFrac}, dryRun=${dryRun})`);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
