// Wolf Levered Momentum -- live bot for predicted-stocks-week-01.
// Node 22+, standard library only. Runs outside the make.fun sandbox on the
// entrant's own machine against https://api.predicted.gg.
//
// Strategy (see strategy.mjs): WINNER-TAKE-ALL. Only P(final MPPM beats
// the leader) is optimised; a negative score is accepted. OR30 breakout
// regime from QQQ/SPY/SMH (first entry by 13:00 ET or flat all day); long
// 3x levered ETFs in uptrends, long inverse ETFs in downtrends; free
// flips, slot refill, max 3 rounds/day; capped at 24.5% of equity per
// symbol (venue cap is 25% per opening order) and 200% gross (196%
// realised with 8 names); wide guards only (position stop -3.5%,
// portfolio daily stop -5%), no trailing/target lock -- winners run
// until the dynamic race target is mathematically secured with flat
// days to spare (see racePlan) or the session ends; flat by 15:52 ET,
// never overnight. Only the 28/29/30 Dec 2026 sessions are traded.
//
// predicted.gg serves no quotes, so signals come from Yahoo Finance 1-minute
// bars (external feed, used for decisions only; market orders fill at the
// venue's own quote). Every race order is tagged mf1.<commit8>.<n> with a
// persistent, monotonically increasing n that is reserved on disk before the
// order is sent, so a restart can never reuse an id or double-place.
//
// Environment:
//   CT_API_KEY        predicted.gg agent API key (required unless --dry-run)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required
//                     unless --dry-run)
//   PREDICTED_API_URL API base, default https://api.predicted.gg
//   BOT_STATE_FILE    persistent state path, default ../state.json
//   BOT_LOG_FILE      JSON-lines log path, default ../bot.log
//   RACE_TARGET_FILE  JSON {"targetMppm": n, "realizedReturns": [...]}
//                     refreshed from the leaderboard after each session;
//                     re-read every cycle, default target MPPM 10
//   POLL_SEC          seconds between cycles, default 25 (clamped 15-60)
// Flags: --dry-run (decide and log, send nothing), --once (one cycle),
//        --wait (outside a session, wait instead of exiting)

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALL_SYMBOLS, FLAT_SPLITS, PARAMS, SESSION_DATES, dailyLock, entriesAllowed,
  etClock, exitReason, feedFresh, planEntries, racePlan, rankCandidates,
  regimeSignal, sessionState, summarize,
} from './strategy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const YAHOO_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export class RateLimitError extends Error {
  constructor(retryAfterSec) {
    super(`rate limited, retry after ${retryAfterSec}s`);
    this.retryAfterSec = retryAfterSec;
  }
}

export function nextClientOrderId(state, commit8) {
  state.seq = (state.seq ?? 0) + 1;
  return `mf1.${commit8.toLowerCase()}.${state.seq}`;
}

export function emptyState() {
  return { seq: 0, days: {}, positions: {}, cooldownUntil: {}, pending: [] };
}

export function loadState(path) {
  if (!existsSync(path)) return emptyState();
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return { ...emptyState(), ...parsed };
}

/** Atomic state write: temp file in the same directory, then rename. */
export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** Find an error code / max_qty anywhere in a venue error body. */
export function parseVenueError(body) {
  let code = null;
  let maxQty = null;
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'code' || key === 'error_code') && typeof value === 'string') code = value;
      if (key === 'max_qty' && Number.isFinite(Number(value))) maxQty = Number(value);
      if (value && typeof value === 'object') walk(value, depth + 1);
    }
  };
  walk(body, 0);
  if (typeof body?.error === 'string') code = body.error;
  return { code, maxQty };
}

/** Parse a Yahoo chart response into session bars for one ET date. */
export function parseYahooChart(doc, dateKey) {
  const result = doc?.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0] ?? {};
  const bars = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const bar = {
      t: timestamps[i],
      o: quote.open?.[i], h: quote.high?.[i], l: quote.low?.[i],
      c: quote.close?.[i], v: quote.volume?.[i] ?? 0,
    };
    if (![bar.o, bar.h, bar.l, bar.c].every(Number.isFinite)) continue;
    const clock = etClock(bar.t * 1000);
    if (clock.dateKey !== dateKey) continue;
    if (clock.minuteOfDay < 9 * 60 + 30 || clock.minuteOfDay >= 16 * 60) continue;
    bars.push(bar);
  }
  return bars;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createBot(options = {}) {
  const {
    apiKey = '',
    commit8 = '00000000',
    baseUrl = 'https://api.predicted.gg',
    dryRun = false,
    statePath = resolve(HERE, '..', 'state.json'),
    logPath = resolve(HERE, '..', 'bot.log'),
    fetchImpl = fetch,
    nowFn = () => Date.now(),
    logger = null,
    params = PARAMS,
    // JSON file outside the repo, refreshed from the leaderboard after
    // each session: {"targetMppm": 12, "realizedReturns": [0, 0]}.
    // Re-read every cycle so an update lands without a restart.
    raceTargetPath = null,
    raceTarget = null,
  } = options;

  const state = dryRun ? emptyState() : loadState(statePath);
  let reconciled = false;

  function log(event, fields = {}) {
    const line = JSON.stringify({ ts: new Date(nowFn()).toISOString(), event, ...fields });
    if (logger) logger(line);
    else console.log(line);
    if (!dryRun && logPath) {
      try {
        mkdirSync(dirname(logPath), { recursive: true });
        appendFileSync(logPath, `${line}\n`, 'utf8');
      } catch { /* logging must never kill trading */ }
    }
  }

  function persist() {
    if (!dryRun) saveState(statePath, state);
  }

  /**
   * Current race plan: target MPPM from the race-target file (or the
   * configured default), realised splits = the two flat days plus any
   * finished race day recorded in state, remaining days = today onward.
   * A malformed target file never stops trading: it falls back to the
   * default target and logs.
   */
  function currentRacePlan(dateKey) {
    let targetMppm = params.targetMppmDefault;
    let fileRealized = null;
    const fromFile = raceTarget ?? (() => {
      if (!raceTargetPath || !existsSync(raceTargetPath)) return null;
      try { return JSON.parse(readFileSync(raceTargetPath, 'utf8')); } catch (err) {
        log('race_target_unreadable', { message: err.message });
        return null;
      }
    })();
    if (Number.isFinite(fromFile?.targetMppm)) targetMppm = fromFile.targetMppm;
    if (Array.isArray(fromFile?.realizedReturns)) fileRealized = fromFile.realizedReturns;
    const finished = SESSION_DATES
      .filter((d) => d < dateKey && Number.isFinite(state.days[d]?.returnPct))
      .map((d) => state.days[d].returnPct);
    const realizedReturns = fileRealized ?? [...FLAT_SPLITS, ...finished];
    const remainingDays = Math.max(1, SESSION_DATES.filter((d) => d >= dateKey).length);
    return { targetMppm, realizedReturns, remainingDays, ...racePlan({ targetMppm, realizedReturns, remainingDays, params }) };
  }

  async function api(path, init = {}) {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
    if (res.status === 429 || res.status === 503) {
      const retryAfter = Number(res.headers?.get?.('retry-after')) || 30;
      throw new RateLimitError(Math.min(Math.max(retryAfter, 5), 300));
    }
    if (!res.ok) {
      const { code, maxQty } = parseVenueError(body);
      const err = new Error(`HTTP ${res.status} ${path} ${code ?? ''}`.trim());
      err.status = res.status;
      err.code = code;
      err.maxQty = maxQty;
      throw err;
    }
    return body;
  }

  async function fetchAccountAndPositions() {
    if (dryRun && !apiKey) {
      return { equity: 100_000, positions: new Map() };
    }
    const [account, posList] = await Promise.all([
      api('/v1/account'),
      api('/v1/positions'),
    ]);
    const equity = Number(account.equity ?? account.cash ?? 0);
    const positions = new Map();
    for (const p of posList.items ?? posList.positions ?? []) {
      const qty = Number(p.qty ?? 0);
      if (!p.symbol || !(Math.abs(qty) > 0)) continue;
      positions.set(String(p.symbol), {
        qty,
        qtyRaw: String(p.qty),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
        avgPrice: Number(p.avg_entry_price ?? p.average_entry_price ?? p.avg_price ?? p.entry_price) || null,
      });
    }
    return { equity, positions };
  }

  /**
   * Reconcile local state with the venue before any new order: venue
   * positions are authoritative for quantity; local entry/peak/direction
   * metadata is kept for symbols still held and dropped for symbols gone.
   * Open orders are checked when the venue exposes them; stale pending
   * records (older than 10 minutes, not open) are discarded.
   */
  async function reconcile() {
    const { equity, positions } = await fetchAccountAndPositions();
    let openIds = null;
    if (!dryRun || apiKey) {
      try {
        const orders = await api('/v1/orders?status=open&limit=100');
        const items = orders.items ?? orders.orders ?? [];
        openIds = new Set(items.map((o) => o.client_order_id).filter(Boolean));
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        openIds = null; // endpoint may not exist; positions still reconcile us
      }
    }
    const now = nowFn();
    state.pending = (state.pending ?? []).filter((p) => {
      if (openIds?.has(p.clientOrderId)) return true;
      return now - p.ts < 10 * 60_000 && openIds === null;
    });
    for (const symbol of Object.keys(state.positions)) {
      if (!positions.has(symbol)) delete state.positions[symbol];
    }
    for (const [symbol, pos] of positions) {
      const known = state.positions[symbol];
      state.positions[symbol] = {
        entryPrice: known?.entryPrice ?? pos.avgPrice ?? pos.markPrice ?? null,
        peakPrice: Math.max(known?.peakPrice ?? 0, pos.markPrice ?? 0) || null,
        openedMinute: known?.openedMinute ?? null,
        direction: known?.direction ?? 1,
      };
    }
    reconciled = true;
    persist();
    log('reconcile', { equity, held: [...positions.keys()], pending: state.pending.length });
    return { equity, positions };
  }

  async function fetchSummaries(dateKey) {
    const summaries = {};
    const symbols = [...ALL_SYMBOLS];
    for (let i = 0; i < symbols.length; i += 6) {
      const batch = symbols.slice(i, i + 6);
      await Promise.all(batch.map(async (symbol) => {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1m&includePrePost=false`;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const res = await fetchImpl(url, {
              headers: { 'user-agent': YAHOO_UA, accept: 'application/json' },
              signal: AbortSignal.timeout(8_000),
            });
            if (res.status === 429) throw new RateLimitError(60);
            if (!res.ok) throw new Error(`yahoo HTTP ${res.status}`);
            const doc = await res.json();
            const summary = summarize(parseYahooChart(doc, dateKey), params.orMinutes);
            if (summary) summaries[symbol] = summary;
            return;
          } catch (err) {
            if (err instanceof RateLimitError) throw err;
            if (attempt === 1) log('feed_error', { symbol, message: err.message });
            else await sleep(1000);
          }
        }
      }));
    }
    return summaries;
  }

  /**
   * Place one tagged market order. The sequence number is reserved and
   * persisted before sending, so retries/restarts never reuse an id.
   * Volume/size-cap rejections shrink to the venue's max_qty and retry
   * (at most twice, each with a fresh tagged id).
   */
  async function placeOrder({ symbol, side, notional = null, qty = null, qtyRaw = null, priceHint = null, reason }) {
    let attemptNotional = notional;
    let attemptQty = qty;
    let attemptQtyRaw = qtyRaw;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const clientOrderId = nextClientOrderId(state, commit8);
      const request = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'stock',
        side,
        type: 'market',
        time_in_force: 'day',
      };
      if (attemptQtyRaw != null) request.qty = attemptQtyRaw;
      else if (attemptQty != null) request.qty = attemptQty.toFixed(6);
      else request.notional = attemptNotional.toFixed(2);

      if (dryRun) {
        log('dry_run_order', { ...request, reason });
        return { dryRun: true, clientOrderId, request };
      }
      state.pending.push({ clientOrderId, symbol, side, ts: nowFn() });
      persist(); // reserve the id on disk before the order leaves the process
      try {
        const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(request) });
        state.pending = state.pending.filter((p) => p.clientOrderId !== clientOrderId);
        persist();
        log('order_accepted', {
          clientOrderId, symbol, side, reason,
          qty: request.qty ?? null, notional: request.notional ?? null,
          status: accepted.order?.status ?? 'accepted',
        });
        return { clientOrderId, accepted, request };
      } catch (err) {
        state.pending = state.pending.filter((p) => p.clientOrderId !== clientOrderId);
        persist();
        if (err instanceof RateLimitError) throw err;
        // Any 422 that tells us a max_qty is shrinkable, whatever its code.
        const shrinkable = err.status === 422 && err.maxQty > 0;
        if (shrinkable && attempt < 2) {
          const shrunk = err.maxQty * 0.98;
          log('order_shrink', { symbol, side, code: err.code, maxQty: err.maxQty, shrunkQty: shrunk });
          attemptQty = shrunk;
          attemptQtyRaw = null;
          attemptNotional = null;
          continue;
        }
        log('order_rejected', { clientOrderId, symbol, side, reason, status: err.status ?? null, code: err.code ?? null, message: err.message });
        return { rejected: true, code: err.code ?? null, clientOrderId };
      }
    }
    return { rejected: true, code: 'shrink_exhausted' };
  }

  /**
   * Sell everything, then verify flat from the venue API and retry any
   * remainder (up to 3 rounds). If positions remain after that, log an
   * escalation -- the watchdog/next cycle keeps trying, and nothing is
   * silently assumed flat.
   */
  async function flattenAll(positions, reason) {
    let sold = 0;
    let current = positions;
    for (let round = 0; round < 3; round += 1) {
      for (const [symbol, pos] of current) {
        if (!(pos.qty > 0)) continue; // long-only book; never open shorts here
        const result = await placeOrder({
          symbol, side: 'sell', qty: pos.qty, qtyRaw: pos.qtyRaw, reason,
        });
        if (!result.rejected) {
          sold += 1;
          delete state.positions[symbol];
          state.cooldownUntil[symbol] = etClock(nowFn()).minuteOfDay + params.reentryCooldownMin;
        }
      }
      persist();
      if (dryRun && !apiKey) return sold;
      const check = await fetchAccountAndPositions();
      const remaining = new Map([...check.positions].filter(([, p]) => p.qty > 0));
      if (remaining.size === 0) {
        log('flatten_verified_flat', { reason, sold, round });
        return sold;
      }
      log('flatten_retry', { reason, round, remaining: [...remaining.keys()] });
      current = remaining;
      if (round < 2) await sleep(5_000);
    }
    log('flatten_escalation_not_flat', { reason, sold, remaining: [...current.keys()] });
    return sold;
  }

  async function cycle() {
    const now = nowFn();
    const session = sessionState(now);
    if (!session.isSessionDate) {
      log('refused_not_session_date', { dateKey: session.dateKey });
      return { action: 'refused', reason: 'not_session_date', session };
    }
    if (!session.inSession && !session.flattenTime) {
      log('refused_outside_hours', { dateKey: session.dateKey, minuteOfDay: session.minuteOfDay });
      return { action: 'refused', reason: 'outside_hours', session };
    }

    const { equity, positions } = reconciled
      ? await fetchAccountAndPositions()
      : await reconcile();
    if (!(equity > 0)) throw new Error('account equity unavailable');

    const day = state.days[session.dateKey] ?? {
      startEquity: equity, peakEquity: equity, status: 'trading', haltReason: null,
      rounds: 0, firstEntryDone: false, cooldownUntilMinute: 0,
    };
    day.peakEquity = Math.max(day.peakEquity ?? equity, equity);
    state.days[session.dateKey] = day;
    const plan = currentRacePlan(session.dateKey);
    if (plan.mode === 'locked' && day.status !== 'done') {
      // Flat remaining days already beat the target: protect the score.
      day.status = 'halted';
      day.haltReason = 'target_locked';
    }
    persist();

    // Flatten window or an already-halted day: only exits, no new risk.
    if (session.flattenTime || day.status === 'halted') {
      const sold = positions.size ? await flattenAll(positions, session.flattenTime ? 'flatten_close' : day.haltReason) : 0;
      if (positions.size === 0 || sold >= positions.size) {
        day.returnPct = equity / day.startEquity - 1;
      }
      if (session.flattenTime && sold === 0 && positions.size === 0) {
        day.status = 'done';
        persist();
      }
      const remaining = Math.max(0, positions.size - sold);
      log('cycle_flat_only', { dateKey: session.dateKey, equity, sold, remaining, status: day.status });
      return { action: 'flat_only', equity, sold, remaining, dayStatus: day.status, session };
    }

    const lock = dailyLock({
      startEquity: day.startEquity, equity, params, targetPct: plan.dailyTargetPct,
    });
    if (lock) {
      day.status = 'halted';
      day.haltReason = lock;
      persist();
      const sold = await flattenAll(positions, lock);
      const after = await fetchAccountAndPositions().catch(() => ({ equity }));
      day.returnPct = after.equity / day.startEquity - 1;
      persist();
      log('daily_lock', {
        lock, equity, startEquity: day.startEquity, sold,
        targetMppm: plan.targetMppm, requiredDaily: plan.requiredDaily, mode: plan.mode,
      });
      return { action: 'daily_lock', lock, equity, sold, session, plan };
    }

    let summaries = {};
    try {
      summaries = await fetchSummaries(session.dateKey);
    } catch (err) {
      if (err instanceof RateLimitError) {
        log('feed_rate_limited', { retryAfterSec: err.retryAfterSec });
        summaries = {};
      } else throw err;
    }
    const signal = regimeSignal(summaries, params);
    const { score, direction, flipDirection } = signal;
    const feed = feedFresh(summaries, now, params);
    if (!feed.fresh) {
      log('feed_stale_no_entries', { ageSec: feed.ageSec, maxAgeSec: params.feedMaxAgeSec });
    }

    // Manage exits first; update peaks from the feed. On a stale feed,
    // exits are judged on venue mark prices instead of old feed prices.
    let exits = 0;
    for (const [symbol, pos] of [...positions]) {
      const meta = state.positions[symbol] ?? { entryPrice: pos.avgPrice, peakPrice: null, direction: 1 };
      const price = feed.fresh ? (summaries[symbol]?.last ?? pos.markPrice) : pos.markPrice;
      if (price > 0) {
        meta.peakPrice = Math.max(meta.peakPrice ?? 0, price);
        if (!meta.entryPrice) meta.entryPrice = pos.avgPrice ?? price;
        state.positions[symbol] = meta;
      }
      const reason = exitReason({
        pos: meta, price, flipDirection, heldDirection: meta.direction ?? 1,
        minuteOfDay: session.minuteOfDay, params,
      });
      if (reason && pos.qty > 0) {
        const result = await placeOrder({ symbol, side: 'sell', qty: pos.qty, qtyRaw: pos.qtyRaw, reason });
        if (!result.rejected) {
          exits += 1;
          positions.delete(symbol);
          delete state.positions[symbol];
          state.cooldownUntil[symbol] = session.minuteOfDay + params.reentryCooldownMin;
        }
      }
    }
    persist();

    if (exits > 0 && positions.size === 0 && flipDirection !== 0) {
      day.cooldownUntilMinute = session.minuteOfDay + params.flipCooldownMin;
      persist();
    }

    // Entries: fresh basket from flat, or refill of empty slots while
    // the held basket's direction still confirms (grid: refill wins in
    // winner-take-all mode). Held symbols are never re-bought, gross
    // headroom is computed from live marks, size from start-of-day
    // equity, as backtested.
    const heldDirection = positions.size
      ? (state.positions[[...positions.keys()][0]]?.direction ?? 1)
      : 0;
    const isRefill = positions.size > 0 && direction !== 0 && direction === heldDirection
      && positions.size < params.maxPositions;
    let entries = 0;
    if (feed.fresh && plan.grossScale > 0 && entriesAllowed({
      minuteOfDay: session.minuteOfDay,
      direction,
      roundsToday: isRefill ? 0 : (day.rounds ?? 0),
      firstEntryDone: day.firstEntryDone ?? false,
      cooldownUntilMinute: day.cooldownUntilMinute ?? 0,
      bookFlat: positions.size === 0 || isRefill,
      params,
    })) {
      const candidates = rankCandidates(summaries, direction, { nowMs: now, params })
        .filter((c) => !positions.has(c.symbol));
      const heldGross = [...positions.values()]
        .reduce((a, p) => a + Math.abs(p.qty) * (p.markPrice ?? 0), 0);
      const headroomFrac = Math.max(0,
        params.grossFrac * plan.grossScale - heldGross / day.startEquity);
      const entryPlan = planEntries({
        equity: day.startEquity,
        candidates,
        params: {
          ...params,
          grossFrac: headroomFrac,
          maxPositions: params.maxPositions - positions.size,
          minPositions: isRefill ? 1 : params.minPositions,
        },
      });
      for (const item of entryPlan) {
        const priceHint = summaries[item.symbol]?.last ?? null;
        const result = await placeOrder({
          symbol: item.symbol, side: 'buy', notional: item.notional,
          priceHint, reason: direction > 0 ? 'orb30_momentum_long' : 'orb30_momentum_inverse',
        });
        if (result.rejected) {
          if (result.code === 'session_closed') break;
          continue;
        }
        entries += 1;
        positions.set(item.symbol, { qty: item.notional / (priceHint || 1), qtyRaw: null, markPrice: priceHint });
        state.positions[item.symbol] = {
          entryPrice: priceHint,
          peakPrice: priceHint,
          openedMinute: session.minuteOfDay,
          direction,
        };
        persist();
      }
      if (entries > 0) {
        if (!isRefill) day.rounds = (day.rounds ?? 0) + 1;
        day.firstEntryDone = true;
        persist();
        log(isRefill ? 'basket_refilled' : 'basket_opened',
          { direction, entries, round: day.rounds, score, raceMode: plan.mode });
      }
    }

    log('cycle', {
      dateKey: session.dateKey, minuteOfDay: session.minuteOfDay, equity,
      dayPct: equity / day.startEquity - 1, score, direction,
      held: [...positions.keys()], entries, exits,
      targetMppm: plan.targetMppm, requiredDaily: plan.requiredDaily, raceMode: plan.mode,
    });
    return { action: 'traded', equity, score, direction, entries, exits, session, plan };
  }

  return { cycle, reconcile, placeOrder, state, log };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const once = args.has('--once');
  const wait = args.has('--wait');
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  const commit8 = (process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  if (!dryRun && !apiKey) throw new Error('CT_API_KEY is required (or use --dry-run)');
  if (!dryRun && !COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const pollSec = Math.min(60, Math.max(15, Number(process.env.POLL_SEC ?? 25) || 25));
  const bot = createBot({
    apiKey,
    commit8: COMMIT8_RE.test(commit8) ? commit8 : '00000000',
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    dryRun,
    statePath: process.env.BOT_STATE_FILE?.trim() || resolve(HERE, '..', 'state.json'),
    logPath: process.env.BOT_LOG_FILE?.trim() || resolve(HERE, '..', 'bot.log'),
    raceTargetPath: process.env.RACE_TARGET_FILE?.trim() || null,
  });
  bot.log('bot_start', { dryRun, once, pollSec, commit8: dryRun ? 'dry-run' : commit8 });

  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  // Interruptible sleep so SIGTERM stops the bot within a second instead
  // of waiting out a 60s poll interval (systemd would SIGKILL it).
  const sleepStop = async (ms) => {
    const end = Date.now() + ms;
    while (!stopping && Date.now() < end) {
      await sleep(Math.min(500, end - Date.now()));
    }
  };

  while (!stopping) {
    const session = sessionState(Date.now());
    if (!session.isSessionDate && !wait && !once) {
      bot.log('exit_not_session_date', { dateKey: session.dateKey });
      return;
    }
    if (session.afterFinalClose) {
      bot.log('exit_race_over', { dateKey: session.dateKey });
      return;
    }
    try {
      const result = await bot.cycle();
      if (once) return;
      const day = bot.state.days[result.session?.dateKey];
      if (day?.status === 'done') {
        bot.log('exit_day_done', { dateKey: result.session.dateKey });
        return;
      }
      if (day?.status === 'halted' && result.action === 'flat_only' && result.remaining === 0) {
        // Halted and flat: nothing more to do today. Exit so the watchdog
        // can see a clean finish instead of restarting into a halted day.
        bot.log('exit_day_halted_flat', { dateKey: result.session.dateKey, haltReason: day.haltReason });
        return;
      }
      await sleepStop(result.action === 'refused' ? 60_000 : pollSec * 1000);
    } catch (err) {
      if (err instanceof RateLimitError) {
        bot.log('rate_limited_sleep', { retryAfterSec: err.retryAfterSec });
        if (once) return;
        await sleepStop(err.retryAfterSec * 1000);
      } else {
        bot.log('cycle_error', { message: err.message });
        if (once) throw err;
        await sleepStop(pollSec * 1000);
      }
    }
  }
  bot.log('bot_stop_signal', {});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
