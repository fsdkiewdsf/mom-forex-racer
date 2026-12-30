# mom-forex-racer

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/fsdkiewdsf/mom-forex-racer/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/fsdkiewdsf/mom-forex-racer/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Conservative long/flat forex bot for predicted.gg (`asset_class: "fx"` only), built for MPPM(gamma=10) over five
forex trading days: trend-filtered major pairs (EUR-USD, GBP-USD, AUD-USD, USD-CAD via Kraken public prices),
at most 10% of equity in any single pair (8% default), 25% max gross, orders stepped in at ≤4% of equity,
a 0.4% stop-loss/trailing exit, volatility-scaled sizing with a gate on fresh entries, a 2% equity-drawdown circuit breaker, ≥5 minutes between orders per pair, and
no orders during the daily 16:55–17:15 New York rollover pause or the Dec 31 17:00 NY – Jan 3 17:00 NY
New Year/weekend closure. Every race order is tagged `mf1.<commit8>.<n>` via `RACE_COMMIT8`. Node 22,
zero third-party dependencies; `DRY_RUN=1` logs intended orders without placing any.

## Binding (`PREDICTED.json`)

`PREDICTED.json` at the repo root binds this entry to a fresh predicted.gg agent. It ships as the starter
placeholder and must be replaced before submission: run `node/bind.mjs` with `CT_API_KEY`,
`MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID` and `PREDICTED_AGENT_HANDLE` set. The helper computes the
deterministic `mf1:<base32>` bind nonce, places one far-below-touch resting BTC-USD limit buy
(qty `0.0001`, limit `1`, GTC — taken around the clock, never fills, so it adds no fill), and writes the
signed `{ handle, order, receipt }` payload to `PREDICTED.json`. The sandbox entrypoint `main.ts` validates
`handle`, `order.agent_id`, `receipt.signature` and `receipt.client_order_id` (plus `receipt.agent_id`/`order.client_order_id` cross-checks) before copying that file to `/output/PREDICTED.json` (offline, `env_secrets: false`); the live bot runs on your own
machine with `CT_API_KEY` from the environment — never commit keys.

## Run it

```sh
cd node
# 1. Bind your fresh predicted.gg agent (writes ../PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... node bind.mjs
# 2. Dry-run first (logs orders, places none; key optional)
DRY_RUN=1 ONCE=1 RACE_COMMIT8=<first-8-hex-of-submitted-commit> node bot.mjs
# 3. Live race bot
CT_API_KEY=... RACE_COMMIT8=<first-8-hex-of-submitted-commit> node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=fsdkiewdsf&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
