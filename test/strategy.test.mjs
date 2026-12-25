import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  PARAMS, dailyLock, entriesAllowed, exitReason,
  feedFresh, mppm, planEntries, racePlan, rankCandidates, regimeSignal,
  requiredDailyReturn, sessionState, summarize,
} from '../node/strategy.mjs';
import { base32Lower, computeBindNonce } from '../node/bind.mjs';
import { createBot, nextClientOrderId, parseVenueError, parseYahooChart } from '../node/bot.mjs';

const tmpState = () => join(mkdtempSync(join(tmpdir(), 'wolf-test-')), 'state.json');

function barsFromCloses(closes, startMinute = 9 * 60 + 30) {
  return closes.map((c, i) => ({
    t: 0, minute: startMinute + i,
    o: i === 0 ? c : closes[i - 1], h: c * 1.001, l: c * 0.999, c, v: 1000,
  }));
}

test('bind nonce matches the documented formula (independent vector)', () => {
  // Vector computed with Python hashlib + base64.b32encode.
  assert.equal(
    computeBindNonce('predicted-stocks-week-01', 'acct-123', 'agt_test123'),
    'mf1:gqdussiln7bikwhrrax5ngwevzuicl5emtjfhczz',
  );
  assert.match(computeBindNonce('s', 'a', 'b'), /^mf1:[a-z2-7]{40}$/);
  assert.equal(base32Lower(Buffer.from('f')), 'my');
  assert.equal(base32Lower(Buffer.from('fo')), 'mzxq');
  assert.equal(base32Lower(Buffer.from('foo')), 'mzxw6');
});

test('race order ids are tagged and strictly monotonic', () => {
  const state = { seq: 0 };
  assert.equal(nextClientOrderId(state, 'ABCDEF12'), 'mf1.abcdef12.1');
  assert.equal(nextClientOrderId(state, 'abcdef12'), 'mf1.abcdef12.2');
  assert.equal(state.seq, 2);
});

test('session guard only allows the three race sessions in market hours', () => {
  // 28 Dec 2026 10:00 ET = 15:00 UTC (EST).
  assert.equal(sessionState(Date.UTC(2026, 11, 28, 15, 0)).inSession, true);
  // 25 Dec 2026 (holiday, not a race session).
  assert.equal(sessionState(Date.UTC(2026, 11, 25, 15, 0)).inSession, false);
  // 28 Dec pre-market 08:00 ET.
  assert.equal(sessionState(Date.UTC(2026, 11, 28, 13, 0)).inSession, false);
  // 30 Dec 15:55 ET is flatten time.
  const flat = sessionState(Date.UTC(2026, 11, 30, 20, 55));
  assert.equal(flat.flattenTime, true);
  assert.equal(flat.inSession, true);
});

test('opening-range breakout drives the regime signal both ways', () => {
  const up = [];
  for (let i = 0; i < 60; i += 1) up.push(100 + i * 0.05);
  const down = up.map((c) => 200 - c);
  const upSummaries = { QQQ: summarize(barsFromCloses(up)), SPY: summarize(barsFromCloses(up)), SMH: summarize(barsFromCloses(up)) };
  const downSummaries = { QQQ: summarize(barsFromCloses(down)), SPY: summarize(barsFromCloses(down)), SMH: summarize(barsFromCloses(down)) };
  assert.equal(regimeSignal(upSummaries).direction, 1);
  assert.equal(regimeSignal(downSummaries).direction, -1);
  assert.equal(regimeSignal(downSummaries).flipDirection, -1);
  // Flat tape: no breakout, no direction -- the bot stays out.
  const flat = { QQQ: summarize(barsFromCloses(Array(60).fill(100))), SPY: summarize(barsFromCloses(Array(60).fill(100))), SMH: summarize(barsFromCloses(Array(60).fill(100))) };
  assert.equal(regimeSignal(flat).direction, 0);
});

test('candidates are direction-correct and ranked by momentum', () => {
  const strong = summarize(barsFromCloses(Array.from({ length: 40 }, (_, i) => 50 + i * 0.2)));
  const weak = summarize(barsFromCloses(Array.from({ length: 40 }, (_, i) => 50 + i * 0.02)));
  const ranked = rankCandidates({ TQQQ: weak, SOXL: strong, SQQQ: strong }, 1);
  assert.deepEqual(ranked.map((r) => r.symbol), ['SOXL', 'TQQQ']);
  const inverse = rankCandidates({ TQQQ: strong, SQQQ: weak, SOXS: strong }, -1);
  assert.deepEqual(inverse.map((r) => r.symbol), ['SOXS', 'SQQQ']);
});

test('sizing respects per-symbol cap, gross cap, and minimum basket', () => {
  const equity = 100_000;
  const candidates = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
    .map((symbol, i) => ({ symbol, momentum: 0.02 - i * 0.001 }));
  const plan = planEntries({ equity, candidates });
  assert.ok(plan.length <= PARAMS.maxPositions);
  for (const item of plan) assert.ok(item.notional <= PARAMS.perSymbolFrac * equity);
  const gross = plan.reduce((a, b) => a + b.notional, 0);
  assert.ok(gross <= PARAMS.grossFrac * equity + 0.01);
  assert.ok(gross > 1.7 * equity, 'aggressive gross when eight movers qualify');
  // Strongest mover gets at least as much as the weakest.
  assert.ok(plan[0].notional >= plan[plan.length - 1].notional);
  // Fewer than minPositions candidates: no basket at all.
  assert.deepEqual(planEntries({ equity, candidates: candidates.slice(0, 2) }), []);
});

test('exit rules: wide stop only, no trailing/hard target, flip, flatten', () => {
  const pos = { entryPrice: 100, peakPrice: 100 };
  assert.equal(exitReason({ pos, price: 96.4, heldDirection: 1, minuteOfDay: 700 }), 'stop_loss');
  assert.equal(exitReason({ pos, price: 98, heldDirection: 1, minuteOfDay: 700 }), null, 'no tight stop');
  assert.equal(exitReason({ pos, price: 130, heldDirection: 1, minuteOfDay: 700 }), null, 'winners run');
  const peaked = { entryPrice: 100, peakPrice: 120 };
  assert.equal(exitReason({ pos: peaked, price: 110, heldDirection: 1, minuteOfDay: 700 }), null, 'no trailing lock');
  assert.equal(exitReason({ pos, price: 100.5, flipDirection: -1, heldDirection: 1, minuteOfDay: 700 }), 'regime_flip');
  assert.equal(exitReason({ pos, price: 100.5, flipDirection: 1, heldDirection: -1, minuteOfDay: 700 }), 'regime_flip');
  assert.equal(exitReason({ pos, price: 100.5, flipDirection: 1, heldDirection: 1, minuteOfDay: PARAMS.flattenMin }), 'flatten_close');
  assert.equal(exitReason({ pos, price: 101, heldDirection: 1, minuteOfDay: 700 }), null);
});

test('daily locks: wide portfolio stop -5%, no fixed target', () => {
  const start = 100_000;
  assert.equal(dailyLock({ startEquity: start, equity: 130_000 }), null, 'no fixed target lock');
  assert.equal(dailyLock({ startEquity: start, equity: 94_900 }), 'daily_stop');
  assert.equal(dailyLock({ startEquity: start, equity: 96_000 }), null);
  assert.equal(dailyLock({ startEquity: start, equity: 99_000 }), null);
});

test('race maths: MPPM formula and required daily return invert each other', () => {
  // Two flat splits + three +6.58% days lands at the leader-flat ~8.5.
  assert.ok(Math.abs(mppm([0, 0, 0.0658, 0.0658, 0.0658]) - 8.5) < 0.05);
  assert.ok(Math.abs(mppm([0, 0, 0, 0, 0])) < 1e-12);
  assert.equal(mppm([0.1, -1, 0, 0, 0]), -100, 'ruin split is the -100 floor');
  for (const target of [8.5, 12, 16]) {
    const need = requiredDailyReturn({ targetMppm: target, realizedReturns: [0, 0], remainingDays: 3 });
    assert.ok(Math.abs(mppm([0, 0, need, need, need]) - target) < 1e-9);
  }
  // A banked big day lowers the remaining need; a loss raises it.
  const afterWin = requiredDailyReturn({ targetMppm: 12, realizedReturns: [0, 0, 0.15], remainingDays: 2 });
  const afterLoss = requiredDailyReturn({ targetMppm: 12, realizedReturns: [0, 0, -0.03], remainingDays: 2 });
  assert.ok(afterWin < 0.1015 && afterLoss > 0.1015);
});

test('race plan: locked, defensive, chase, and impossible target still chases', () => {
  // Already beating the target with flat days left: stop, protect it.
  const locked = racePlan({ targetMppm: 8.5, realizedReturns: [0, 0, 0.2, 0.2], remainingDays: 1 });
  assert.equal(locked.mode, 'locked');
  assert.equal(locked.grossScale, 0);
  assert.ok(locked.requiredDaily <= 0);
  // Small remaining need: halve gross.
  const defensive = racePlan({ targetMppm: 8.5, realizedReturns: [0, 0, 0.12, 0.12], remainingDays: 1 });
  assert.equal(defensive.mode, 'defensive');
  assert.equal(defensive.grossScale, PARAMS.defensiveGrossScale);
  // Normal chase at maximum gross. No intraday lock on day one: today
  // alone cannot secure the win, and banking at pace kills the tail.
  const chase = racePlan({ targetMppm: 12, realizedReturns: [0, 0], remainingDays: 3 });
  assert.equal(chase.mode, 'chase');
  assert.equal(chase.grossScale, 1);
  assert.ok(Math.abs(chase.requiredDaily - 0.1015) < 0.001);
  assert.equal(chase.dailyTargetPct, Infinity);
  // Last day, pace nearly banked: lock threshold is today's securing
  // return, and reaching it banks the day.
  const lastDay = racePlan({ targetMppm: 12, realizedReturns: [0, 0, 0.1, 0.1], remainingDays: 1 });
  assert.ok(Math.abs(lastDay.dailyTargetPct - 0.1044) < 0.001);
  // Impossible target (realised losses cap the score): still chase at
  // full gross with no target lock -- the leader may fall.
  const impossible = racePlan({ targetMppm: 29.7, realizedReturns: [0, 0, -0.05, -0.05], remainingDays: 1 });
  assert.equal(impossible.requiredDaily, Infinity);
  assert.equal(impossible.mode, 'chase');
  assert.equal(impossible.grossScale, 1);
  assert.equal(impossible.dailyTargetPct, Infinity);
  // Dynamic lock: reaching today's securing return banks the day.
  assert.equal(dailyLock({ startEquity: 100_000, equity: 110_500, targetPct: lastDay.dailyTargetPct }), 'daily_target');
  assert.equal(dailyLock({ startEquity: 100_000, equity: 105_000, targetPct: lastDay.dailyTargetPct }), null);
  assert.equal(dailyLock({ startEquity: 100_000, equity: 200_000, targetPct: Infinity }), null);
});

test('entries: window, first-entry deadline, rounds, flat book', () => {
  const base = { direction: 1, roundsToday: 0, firstEntryDone: false, bookFlat: true };
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 9 * 60 + 59 }), false);
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 10 * 60 }), true);
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 13 * 60 + 1 }), false, 'first entry after 13:00 refused');
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 13 * 60, firstEntryDone: true, roundsToday: 1 }), true);
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 10 * 60, direction: 0 }), false);
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 10 * 60, bookFlat: false }), false, 'no refill');
  assert.equal(entriesAllowed({ ...base, minuteOfDay: 10 * 60, roundsToday: 3, firstEntryDone: true }), false);
});

test('venue error parsing finds code and max_qty nested', () => {
  assert.deepEqual(
    parseVenueError({ error: { code: 'volume_cap', details: { max_qty: '123.5' } } }),
    { code: 'volume_cap', maxQty: 123.5 },
  );
  assert.deepEqual(parseVenueError({ error: 'session_closed' }), { code: 'session_closed', maxQty: null });
});

test('yahoo chart parsing keeps only session bars of the ET date', () => {
  const open = Date.UTC(2026, 11, 28, 14, 30) / 1000; // 09:30 EST
  const doc = {
    chart: {
      result: [{
        timestamp: [open - 3600, open, open + 60, open + 7 * 3600],
        indicators: { quote: [{ open: [1, 100, 101, 102], high: [1, 100, 101, 102], low: [1, 100, 101, 102], close: [1, 100, 101, 102], volume: [1, 10, 10, 10] }] },
      }],
    },
  };
  const bars = parseYahooChart(doc, '2026-12-28');
  assert.equal(bars.length, 2);
  assert.equal(bars[0].c, 100);
});

// --- Bot behaviour with a mock venue (no network, no real orders) ---

function mockVenue({ equity = 100_000, positions: initialPositions = [], orderScript = [] } = {}) {
  const calls = [];
  const positions = [...initialPositions];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    const json = (status, body) => ({
      status, ok: status < 300,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    if (path === '/v1/account') return json(200, { equity });
    if (path === '/v1/positions') return json(200, { items: positions });
    if (path === '/v1/orders' && (init.method ?? 'GET') === 'GET') return json(200, { items: [] });
    if (path === '/v1/orders') {
      const next = orderScript.shift();
      if (next) return json(next.status, next.body);
      const order = JSON.parse(init.body);
      if (order.side === 'sell') {
        const idx = positions.findIndex((p) => p.symbol === order.symbol);
        if (idx >= 0) positions.splice(idx, 1);
      }
      return json(201, { order: { status: 'filled' }, receipt: { order_id: 'ord_1', signature: 'sig' } });
    }
    return json(404, { error: { code: 'not_found' } });
  };
  return { calls, fetchImpl };
}

const silent = () => {};
const inSessionNow = () => Date.UTC(2026, 11, 28, 15, 0); // 10:00 ET

test('reconcile adopts venue positions and drops stale local ones', async () => {
  const venue = mockVenue({ positions: [{ symbol: 'TQQQ', qty: '100', mark_price: '50', avg_entry_price: '49' }] });
  const bot = createBot({
    apiKey: 'test-key', commit8: 'abcdef12', fetchImpl: venue.fetchImpl,
    nowFn: inSessionNow, logger: silent, statePath: tmpState(), logPath: null,
  });
  bot.state.positions = { SOXL: { entryPrice: 10, peakPrice: 11, direction: 1 } };
  const { positions } = await bot.reconcile();
  assert.deepEqual([...positions.keys()], ['TQQQ']);
  assert.equal(bot.state.positions.SOXL, undefined);
  assert.equal(bot.state.positions.TQQQ.entryPrice, 49);
});

test('volume-cap rejection shrinks to max_qty with a fresh tagged id', async () => {
  const venue = mockVenue({
    orderScript: [{ status: 422, body: { error: { code: 'volume_cap', details: { max_qty: 100 } } } }],
  });
  const bot = createBot({
    apiKey: 'test-key', commit8: 'abcdef12', fetchImpl: venue.fetchImpl,
    nowFn: inSessionNow, logger: silent, statePath: tmpState(), logPath: null,
  });
  const result = await bot.placeOrder({ symbol: 'TQQQ', side: 'buy', notional: 24_000, reason: 'test' });
  assert.equal(result.rejected, undefined);
  const posts = venue.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.client_order_id, 'mf1.abcdef12.1');
  assert.equal(posts[1].body.client_order_id, 'mf1.abcdef12.2');
  assert.equal(posts[1].body.qty, '98.000000');
  assert.equal(posts[1].body.asset_class, 'stock');
});

test('dry-run cycle outside a session refuses and sends no orders', async () => {
  const venue = mockVenue();
  const bot = createBot({
    dryRun: true, fetchImpl: venue.fetchImpl, logger: silent,
    nowFn: () => Date.UTC(2026, 11, 25, 15, 0), // holiday
  });
  const result = await bot.cycle();
  assert.equal(result.action, 'refused');
  assert.equal(venue.calls.filter((c) => c.method === 'POST').length, 0);
});

test('flatten window sells every held position', async () => {
  const venue = mockVenue({
    positions: [
      { symbol: 'TQQQ', qty: '100', mark_price: '50' },
      { symbol: 'SOXL', qty: '25.5', mark_price: '80' },
    ],
  });
  const bot = createBot({
    apiKey: 'test-key', commit8: 'abcdef12', fetchImpl: venue.fetchImpl,
    nowFn: () => Date.UTC(2026, 11, 28, 20, 55), // 15:55 ET
    logger: silent, statePath: tmpState(), logPath: null,
  });
  const result = await bot.cycle();
  assert.equal(result.action, 'flat_only');
  assert.equal(result.sold, 2);
  const sells = venue.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(sells.map((s) => [s.body.symbol, s.body.side, s.body.qty]), [
    ['TQQQ', 'sell', '100'],
    ['SOXL', 'sell', '25.5'],
  ]);
  assert.equal(result.remaining, 0, 'flatten verified flat from the API');
});

test('feed freshness: stale or missing regime bars are not fresh', () => {
  const nowMs = Date.UTC(2026, 11, 28, 15, 0);
  const fresh = { QQQ: { lastBarT: nowMs / 1000 - 60 } };
  const stale = { QQQ: { lastBarT: nowMs / 1000 - PARAMS.feedMaxAgeSec - 1 } };
  assert.equal(feedFresh(fresh, nowMs).fresh, true);
  assert.equal(feedFresh(stale, nowMs).fresh, false);
  assert.equal(feedFresh({}, nowMs).fresh, false);
  assert.equal(feedFresh({ QQQ: {} }, nowMs).ageSec, null);
});

test('stale feed blocks new entries even with a strong regime', async () => {
  const venue = mockVenue();
  const openSec = Date.UTC(2026, 11, 28, 14, 30) / 1000; // 09:30 EST
  const risingDoc = () => {
    const timestamp = Array.from({ length: 40 }, (_, i) => openSec + i * 60);
    const close = timestamp.map((_, i) => 100 + i * 0.1);
    return {
      chart: {
        result: [{
          timestamp,
          indicators: {
            quote: [{
              open: close, high: close.map((c) => c * 1.001),
              low: close.map((c) => c * 0.999), close,
              volume: close.map(() => 1000),
            }],
          },
        }],
      },
    };
  };
  const fetchImpl = async (url, init) => {
    if (String(url).includes('query1.finance.yahoo.com')) {
      return {
        status: 200, ok: true, headers: { get: () => null },
        json: async () => risingDoc(), text: async () => '',
      };
    }
    return venue.fetchImpl(url, init);
  };
  // 11:00 ET: last bar is 10:09 ET, far beyond the 240s freshness limit.
  const bot = createBot({
    apiKey: 'test-key', commit8: 'abcdef12', fetchImpl,
    nowFn: () => Date.UTC(2026, 11, 28, 16, 0),
    logger: silent, statePath: tmpState(), logPath: null,
  });
  const result = await bot.cycle();
  assert.equal(result.entries, 0);
  assert.equal(venue.calls.filter((c) => c.method === 'POST').length, 0);
});
