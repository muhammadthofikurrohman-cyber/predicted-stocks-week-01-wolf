// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places one resting
// far-below-touch BTC-USD limit buy (24/7, never fills, so the stock race
// stays pure), and writes { handle, order, receipt } to PREDICTED.json at
// the repository root. Run once, before committing.
//
// Environment (never commit the key):
//   CT_API_KEY              predicted.gg agent API key (required)
//   MAKEFUN_ACCOUNT_ID      make.fun account id (required)
//   PREDICTED_AGENT_ID      predicted.gg agent id, agt_... (required)
//   PREDICTED_AGENT_HANDLE  predicted.gg agent handle (required)
//   PREDICTED_API_URL       API base, default https://api.predicted.gg
//   COMPETITION_SLUG        default predicted-stocks-week-01
//   PREDICTED_OUT           output path, default ../PREDICTED.json

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase, unpadded RFC 4648 base32 of a byte array. */
export function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 0x1f];
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 0x1f];
  return out;
}

/** The 44-character bind nonce: mf1: + 40 base32 chars of the sha256 digest. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function env(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim()
    || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = env('CT_API_KEY');
  const accountId = env('MAKEFUN_ACCOUNT_ID');
  const agentId = env('PREDICTED_AGENT_ID');
  const handle = env('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(here, '..', 'PREDICTED.json'));

  const nonce = computeBindNonce(slug, accountId, agentId);
  const request = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('Unexpected response: expected { order, receipt } with receipt.signature');
  }
  if (accepted.order.client_order_id && accepted.order.client_order_id !== nonce) {
    throw new Error('Venue echoed a different client_order_id than the bind nonce');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Bind written for @${handle}: nonce ${nonce}, order ${accepted.receipt.order_id ?? accepted.order.id ?? '?'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
