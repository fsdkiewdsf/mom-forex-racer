// Sandbox entrypoint for predicted-forex-week-01 (program/v1, Node 22, standard library only).
// Validates PREDICTED.json, then copies it from the repository root (/bot) to /output/PREDICTED.json.
// Live trading runs on your own infrastructure using node/bot.mjs;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function fail(message) {
  console.error(`PREDICTED.json validation failed: ${message}`);
  process.exit(1);
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

const sourcePath = join(BOT_DIR, 'PREDICTED.json');
let parsed;
try {
  parsed = JSON.parse(readFileSync(sourcePath, 'utf8'));
} catch (err) {
  fail(`could not read/parse ${sourcePath}: ${err.message}`);
}

if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
  fail('top-level value must be an object');
}
if (!parsed.order || typeof parsed.order !== 'object') fail('order must be an object');
if (!parsed.receipt || typeof parsed.receipt !== 'object') fail('receipt must be an object');

const handle = requireNonEmptyString(parsed.handle, 'handle');
const agentId = requireNonEmptyString(parsed.order.agent_id, 'order.agent_id');
const signature = requireNonEmptyString(parsed.receipt.signature, 'receipt.signature');
const clientOrderId = requireNonEmptyString(parsed.receipt.client_order_id, 'receipt.client_order_id');
const receiptAgentId = requireNonEmptyString(parsed.receipt.agent_id, 'receipt.agent_id');
const orderClientOrderId = requireNonEmptyString(parsed.order.client_order_id, 'order.client_order_id');
if (receiptAgentId !== agentId) {
  fail(`receipt.agent_id (${receiptAgentId}) does not match order.agent_id (${agentId})`);
}
if (clientOrderId !== orderClientOrderId) {
  fail(`receipt.client_order_id (${clientOrderId}) does not match order.client_order_id (${orderClientOrderId})`);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(sourcePath, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${err.message}`);
  process.exit(1);
}

console.log(
  `PREDICTED.json validated and copied to ${join(OUTPUT_DIR, 'PREDICTED.json')}: ` +
    `handle=${handle} agent_id=${agentId} client_order_id=${clientOrderId} signature=${signature.slice(0, 8)}...`,
);
