// Pure strategy logic for Wolf Levered Momentum (predicted-stocks-week-01).
// No I/O in this module: every function is deterministic and unit-tested.
//
// WINNER-TAKE-ALL MODE. The only objective is P(final MPPM beats the
// leader); the median outcome, places below first, and a negative final
// score are all explicitly accepted. Parameters come from a grid of
// ~3,100 configurations on 58 full NYSE sessions of 5-minute bars
// (1 Oct - 23 Dec 2026, Yahoo, 8bp/fill, signal t filled at t+1 close),
// ranked ONLY by exact-enumeration P(MPPM > 8.5 / 12 / 16 / 20) over
// 2 flat + 3 resampled days. Findings that shaped this design:
//   * Beating 8.5 needs ~+6.6%/day for three days; one -2% day makes
//     the other two need ~+16.9%. So downside below about -1% is already
//     fatal to the objective: tight stops, trailing locks and fixed
//     daily targets only amputate the right tail that is the whole
//     point. Ablations: target +4.5% cut P(beat 8.5) from 1.66% to
//     0.19%, trailing 1.6% to 0.59%, daily stop -2.5% to 0.93%.
//   * What wins is maximum legal gross (200% cap, 24.5%/symbol, 8
//     positions -> 196% realised), a wide 3x basket (a 3-name basket
//     caps at 73.5% gross and scored 0.01%), OR30 (not OR15), first
//     entry by 13:00 ET, free flips and slot refill.
//   * The shipped variant keeps two wide guards (position stop -3.5%,
//     portfolio daily stop -5%) costing only ~0.02pp of P(beat) versus
//     no guards at all, in exchange for a bounded worst day.
// Backtest, shipped configuration: median 0.00%/day, mean +1.13%,
// P(>=+6%) 14%, P(<=-2%) 24%, P(<=-4%) 9%, worst -11.2%, best +19.2%,
// P(MPPM>8.5) ~2.0%, P(MPPM>12) ~0.23%, P(MPPM<=0) ~46% -- versus the
// previous median-optimised configuration at 0.02% / 0% / 41%. The
// absolute level is fragile (dropping the two biggest days cuts it to
// ~0.3%; plausible true P is ~0.3-2%), but the structural choices beat
// the old design in both sample halves. This is a lottery ticket with
// the best available odds, not an expectation of winning.

export const PARAMS = Object.freeze({
  // Opening range: 09:30-10:00 ET. No entries before it completes.
  orMinutes: 30,
  entryStartMin: 10 * 60,
  // First entry from flat only up to 13:00 ET (grid: 12:00 lost a
  // quarter of P(beat), 13:30 added nothing); after that, flat all day.
  firstEntryDeadlineMin: 13 * 60,
  // Flips/refills may enter up to this ET minute.
  entryEndMin: 14 * 60 + 55,
  // Flatten everything from this ET minute-of-day; never hold overnight.
  flattenMin: 15 * 60 + 52,
  // Regime score S = 0.5*mean(ret since open) + 0.5*mean(distance to VWAP)
  // over QQQ/SPY/SMH; direction needs |S| beyond this plus confirmations.
  regimeScoreThreshold: 0.0005,
  // Mean 30-minute return of the indexes must confirm direction by this.
  regimeRet30Threshold: 0.002,
  // Flip exit (free flips won the grid): opposite S beyond this,
  // opposite ret30 beyond flipRet30, >=2 indexes opposite side of VWAP.
  flipScoreThreshold: 0.0002,
  flipRet30Threshold: 0.0005,
  maxPositions: 8,
  minPositions: 3,
  maxRoundsPerDay: 3,
  // Gross cap as a fraction of equity (venue margin is 2x). Realised gross
  // is usually lower: only candidates passing the momentum filter are held,
  // and gross is never forced into weak names.
  grossFrac: 2.0,
  // Per-symbol cap, kept under the venue's 25%-of-equity opening-order
  // cap and never dodged by splitting. 8 x 24.5% = 196% realised max.
  perSymbolFrac: 0.245,
  minPositionFrac: 0.05,
  // Candidate score = 0.55*ret since open + 0.45*ret30m must exceed this;
  // single stocks (NVDA/TSLA) need a much stronger score to join.
  minCandidateScore: 0.002,
  minSingleScore: 0.01,
  // Wide guards only. No trailing lock and no hard target: both cut
  // P(beat) by more than half in ablation. Infinity disables a rule.
  stopPct: 0.035,
  trailActivatePct: Infinity,
  trailPct: Infinity,
  hardTargetPct: Infinity,
  // Portfolio-level daily stop, fraction of start-of-day equity. The
  // daily target is NOT fixed any more: it is the required daily return
  // from racePlan() (gap to the leader). dailyTargetPct is only the
  // fallback when no race target is configured.
  dailyStopPct: -0.05,
  dailyTargetPct: Infinity,
  // Default MPPM target when no race-target file is present (leader
  // flat-final ~8.5, plus room for them to keep scoring). Refreshed
  // from the leaderboard after each session via the target file.
  targetMppmDefault: 10,
  // Required-daily-return at or below this is "pace is safe": halve gross.
  defensiveNeedPct: 0.02,
  defensiveGrossScale: 0.5,
  // Minutes to wait after a flip exit before a new round may enter.
  flipCooldownMin: 0,
  reentryCooldownMin: 0,
  // Feed freshness: if the newest regime bar is older than this, the feed
  // is treated as dead/stale -- no new entries, exits fall back to venue
  // mark prices. Yahoo 1-minute bars normally lag well under a minute;
  // 240s tolerates a slow poll cycle without trading on old prices.
  feedMaxAgeSec: 240,
  // A candidate whose last print is older than this is illiquid/stale and
  // is never bought (some inverse ETFs print sparsely).
  candidateMaxAgeSec: 600,
});

export const REGIME_SYMBOLS = ['QQQ', 'SPY', 'SMH'];

// Levered long / inverse pairs per theme. Direction picks the side; the bot
// only ever goes long an ETF (shorting these is mostly not permitted).
export const THEMES = Object.freeze([
  { name: 'nasdaq', up: 'TQQQ', down: 'SQQQ' },
  { name: 'semis', up: 'SOXL', down: 'SOXS' },
  { name: 'sp500', up: 'SPXL', down: 'SPXS' },
  { name: 'tech', up: 'TECL', down: 'TECS' },
  { name: 'fang', up: 'FNGU', down: 'FNGD' },
  { name: 'smallcap', up: 'TNA', down: 'TZA' },
  { name: 'sp500-ultra', up: 'UPRO', down: 'SPXU' },
]);

export const UP_SINGLES = ['NVDA', 'TSLA'];
export const DOWN_EXTRA = ['UVXY'];

export const ALL_SYMBOLS = Object.freeze([
  ...REGIME_SYMBOLS,
  ...THEMES.flatMap((t) => [t.up, t.down]),
  ...UP_SINGLES,
  ...DOWN_EXTRA,
]);

export const SESSION_DATES = Object.freeze(['2026-12-28', '2026-12-29', '2026-12-30']);

// --- Winner-take-all race maths -------------------------------------------
// Mode: first place or nothing. The ONLY objective is P(final MPPM beats
// the leader); median outcome and paid places below first are explicitly
// not valued, and a negative final score is accepted. Scoring is
// annualized MPPM(gamma=10) over T=5 NYSE-day splits:
//   MPPM = (252/(1-10)) * ln( (1/5) * sum_t (1+r_t)^-9 )
// This agent sat out 23-24 Dec, so two splits are flat (r=0) and the
// three remaining sessions must produce the whole score. The leader's
// live 29.7 over two splits implies a final ~8.5 if they go flat, and
// far more if they keep scoring, so the bot aims at a target MPPM that
// is refreshed from the leaderboard after every session (race-target
// file, outside the repo) instead of a fixed daily percentage.
export const RACE_SPLITS = 5;
export const RACE_GAMMA = 10;
export const FLAT_SPLITS = Object.freeze([0, 0]);

/** Annualized MPPM(gamma=10) of a full set of daily split returns. */
export function mppm(returns) {
  if (!returns?.length) return null;
  let sum = 0;
  for (const r of returns) {
    if (!(r > -1)) return -100; // ruin split: the -100 floor
    sum += (1 + r) ** (1 - RACE_GAMMA);
  }
  return (252 / (1 - RACE_GAMMA)) * Math.log(sum / returns.length);
}

/**
 * Equal daily return needed on each of the remaining days to finish at
 * targetMppm, given the splits already realised. Returns Infinity when
 * even infinite remaining returns cannot reach the target (the realised
 * splits alone cap the score), and a negative number when flat remaining
 * days already beat it.
 */
export function requiredDailyReturn({ targetMppm, realizedReturns, remainingDays }) {
  if (!(remainingDays > 0) || !Number.isFinite(targetMppm)) return Infinity;
  let realisedSum = 0;
  for (const r of realizedReturns ?? []) {
    if (!(r > -1)) return Infinity;
    realisedSum += (1 + r) ** (1 - RACE_GAMMA);
  }
  // Need (1/5)*(realisedSum + k*(1+r)^-9) = exp(-9*target/252).
  const budget = RACE_SPLITS * Math.exp(((1 - RACE_GAMMA) * targetMppm) / 252);
  const perDay = (budget - realisedSum) / remainingDays;
  if (!(perDay > 0)) return Infinity;
  return perDay ** (1 / (1 - RACE_GAMMA)) - 1;
}

/**
 * Return needed TODAY so that even flat remaining days finish above the
 * target. Infinity when today alone cannot secure it (true on day one:
 * two flat splits cap the score no matter what today does).
 */
export function lockTodayReturn({ targetMppm, realizedReturns, remainingDays }) {
  if (!(remainingDays > 0) || !Number.isFinite(targetMppm)) return Infinity;
  let realisedSum = 0;
  for (const r of realizedReturns ?? []) {
    if (!(r > -1)) return Infinity;
    realisedSum += (1 + r) ** (1 - RACE_GAMMA);
  }
  const budget = RACE_SPLITS * Math.exp(((1 - RACE_GAMMA) * targetMppm) / 252);
  const todayTerm = budget - realisedSum - (remainingDays - 1); // later days flat: term 1 each
  if (!(todayTerm > 0)) return Infinity;
  return todayTerm ** (1 / (1 - RACE_GAMMA)) - 1;
}

/**
 * Today's race plan from the gap to the leader:
 *  - locked:    flat remaining days already beat the target -> stop
 *               trading entirely, protect the score (gross scale 0).
 *  - defensive: only a small daily return is still needed -> half gross,
 *               because variance now mostly threatens the win.
 *  - chase:     anything else, including an impossible target (the
 *               leader may still fall) -> maximum permitted gross.
 * The intraday lock threshold is lockTodayReturn, NOT the required
 * pace: the grid showed banking a day at pace (+4.5%/+8% locks) cuts
 * P(beat) by 75-90%, because a monster day is what makes the remaining
 * days attainable. Winners run until the win is mathematically secured
 * with flat days to spare, or the session ends.
 */
export function racePlan({ targetMppm, realizedReturns, remainingDays, params = PARAMS }) {
  const requiredDaily = requiredDailyReturn({ targetMppm, realizedReturns, remainingDays });
  const dailyTargetPct = lockTodayReturn({ targetMppm, realizedReturns, remainingDays });
  if (requiredDaily <= 0) {
    return { requiredDaily, mode: 'locked', grossScale: 0, dailyTargetPct: 0 };
  }
  if (requiredDaily <= params.defensiveNeedPct) {
    return { requiredDaily, mode: 'defensive', grossScale: params.defensiveGrossScale, dailyTargetPct };
  }
  return { requiredDaily, mode: 'chase', grossScale: 1, dailyTargetPct };
}

/** Minutes after midnight ET for an epoch-ms instant, plus the ET date key. */
export function etClock(nowMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(nowMs));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const hour = get('hour') % 24;
  const dateKey = `${get('year')}-${String(get('month')).padStart(2, '0')}-${String(get('day')).padStart(2, '0')}`;
  return { dateKey, minuteOfDay: hour * 60 + get('minute'), second: get('second') };
}

/**
 * Session state for an instant: only the three remaining race sessions,
 * 09:30-16:00 ET, are tradable. Everything else (weekends, holidays,
 * pre/post market) is refused.
 */
export function sessionState(nowMs) {
  const { dateKey, minuteOfDay } = etClock(nowMs);
  const isSessionDate = SESSION_DATES.includes(dateKey);
  const open = 9 * 60 + 30;
  const close = 16 * 60;
  return {
    dateKey,
    minuteOfDay,
    isSessionDate,
    inSession: isSessionDate && minuteOfDay >= open && minuteOfDay < close,
    flattenTime: isSessionDate && minuteOfDay >= PARAMS.flattenMin && minuteOfDay < close + 30,
    afterFinalClose: dateKey > SESSION_DATES[SESSION_DATES.length - 1]
      || (dateKey === SESSION_DATES[SESSION_DATES.length - 1] && minuteOfDay >= close + 30),
  };
}

/** Intraday VWAP from 1-minute bars [{o,h,l,c,v}]; null when no volume. */
export function vwap(bars) {
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    const typical = (b.h + b.l + b.c) / 3;
    if (Number.isFinite(typical) && Number.isFinite(b.v) && b.v > 0) {
      pv += typical * b.v;
      vol += b.v;
    }
  }
  return vol > 0 ? pv / vol : null;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Summarise one symbol's intraday bars (already filtered to today's session,
 * ascending). Returns null when there is not enough data to judge.
 * Bars: [{t (epoch sec), o, h, l, c, v}].
 */
export function summarize(bars, orMinutes = PARAMS.orMinutes) {
  if (!Array.isArray(bars) || bars.length < 5) return null;
  const clean = bars.filter((b) => [b.o, b.h, b.l, b.c].every(Number.isFinite) && b.c > 0);
  if (clean.length < 5) return null;
  const open = clean[0].o > 0 ? clean[0].o : clean[0].c;
  const last = clean[clean.length - 1].c;
  const orBars = clean.slice(0, orMinutes);
  const orHigh = Math.max(...orBars.map((b) => b.h));
  const orLow = Math.min(...orBars.map((b) => b.l));
  const ago = (n) => clean[Math.max(0, clean.length - 1 - n)].c;
  const vw = vwap(clean);
  return {
    open,
    last,
    retOpen: last / open - 1,
    ret15: last / ago(15) - 1,
    ret30: last / ago(30) - 1,
    orHigh,
    orLow,
    orComplete: clean.length >= orMinutes,
    aboveOr: last > orHigh,
    belowOr: last < orLow,
    vwap: vw,
    vsVwap: vw ? last / vw - 1 : 0,
    barCount: clean.length,
    lastBarT: clean[clean.length - 1].t ?? null,
  };
}

/**
 * Feed freshness from regime summaries: true only when at least one regime
 * symbol has a bar no older than feedMaxAgeSec. A dead or stale feed must
 * stop new entries (exits still run on venue mark prices).
 */
export function feedFresh(summaries, nowMs, params = PARAMS) {
  let newest = null;
  for (const symbol of REGIME_SYMBOLS) {
    const t = summaries?.[symbol]?.lastBarT;
    if (Number.isFinite(t)) newest = Math.max(newest ?? 0, t);
  }
  if (newest == null) return { fresh: false, ageSec: null };
  const ageSec = nowMs / 1000 - newest;
  return { fresh: ageSec <= params.feedMaxAgeSec, ageSec };
}

/**
 * Regime signal from QQQ/SPY/SMH summaries, exactly as backtested:
 * direction requires score, VWAP side (>=2), opening-range breakout (>=2),
 * and 30-minute momentum confirmation, all aligned. Also reports whether
 * the opposite flip condition holds for exiting a held basket.
 */
export function regimeSignal(summaries, params = PARAMS) {
  const present = REGIME_SYMBOLS.map((s) => summaries?.[s]).filter((s) => s && s.orComplete);
  if (present.length < 2) {
    return { score: 0, direction: 0, flipDirection: 0, meanRet30: 0, ready: false };
  }
  const score = 0.5 * mean(present.map((s) => s.retOpen))
    + 0.5 * mean(present.map((s) => s.vsVwap));
  const meanRet30 = mean(present.map((s) => s.ret30));
  const aboveVwap = present.filter((s) => s.vsVwap > 0).length;
  const belowVwap = present.filter((s) => s.vsVwap < 0).length;
  const breakoutUp = present.filter((s) => s.aboveOr).length;
  const breakoutDown = present.filter((s) => s.belowOr).length;

  let direction = 0;
  if (score > params.regimeScoreThreshold && aboveVwap >= 2 && breakoutUp >= 2
    && meanRet30 >= params.regimeRet30Threshold) direction = 1;
  else if (score < -params.regimeScoreThreshold && belowVwap >= 2 && breakoutDown >= 2
    && meanRet30 <= -params.regimeRet30Threshold) direction = -1;

  let flipDirection = 0;
  if (score > params.flipScoreThreshold && meanRet30 > params.flipRet30Threshold
    && aboveVwap >= 2) flipDirection = 1;
  else if (score < -params.flipScoreThreshold && meanRet30 < -params.flipRet30Threshold
    && belowVwap >= 2) flipDirection = -1;

  return { score, direction, flipDirection, meanRet30, ready: true };
}

/**
 * Rank candidate symbols for a direction by the backtested score
 * 0.55*ret since open + 0.45*ret30m. Only liquid (fresh print), genuinely
 * moving symbols qualify; single stocks need a far stronger score.
 */
export function rankCandidates(summaries, direction, { nowMs = null, params = PARAMS } = {}) {
  if (direction === 0) return [];
  const symbols = direction > 0
    ? [...THEMES.map((t) => t.up), ...UP_SINGLES]
    : [...THEMES.map((t) => t.down), ...DOWN_EXTRA];
  const ranked = [];
  for (const symbol of symbols) {
    const s = summaries?.[symbol];
    if (!s) continue;
    if (nowMs != null && Number.isFinite(s.lastBarT)
      && nowMs / 1000 - s.lastBarT > params.candidateMaxAgeSec) continue;
    const momentum = 0.55 * s.retOpen + 0.45 * s.ret30;
    const floor = UP_SINGLES.includes(symbol) ? params.minSingleScore : params.minCandidateScore;
    if (momentum <= floor) continue;
    ranked.push({ symbol, momentum, last: s.last });
  }
  ranked.sort((a, b) => b.momentum - a.momentum);
  return ranked.slice(0, params.maxPositions);
}

/**
 * Target notionals for a fresh basket. Weights are proportional to
 * sqrt(candidate score), capped per symbol and in gross, with cap-trimmed
 * amounts redistributed to uncapped symbols. Fewer than minPositions
 * qualifying candidates means no basket at all.
 */
export function planEntries({ equity, candidates, params = PARAMS }) {
  if (!(equity > 0) || !candidates || candidates.length < params.minPositions) return [];
  const fresh = candidates.slice(0, params.maxPositions);
  const weights = fresh.map((c) => Math.sqrt(Math.max(c.momentum, 1e-9)));
  const budget = params.grossFrac * equity;
  const cap = params.perSymbolFrac * equity;
  const notionals = fresh.map(() => 0);
  let remaining = budget;
  let open = fresh.map((_, i) => i);
  while (remaining > 0.01 && open.length) {
    const openWeight = open.reduce((a, i) => a + weights[i], 0);
    const stillOpen = [];
    let spentThisRound = 0;
    for (const i of open) {
      const share = (remaining * weights[i]) / openWeight;
      const add = Math.min(share, cap - notionals[i]);
      notionals[i] += add;
      spentThisRound += add;
      if (cap - notionals[i] > 0.01) stillOpen.push(i);
    }
    remaining -= spentThisRound;
    if (spentThisRound <= 0.01) break;
    open = stillOpen;
  }
  const plan = [];
  fresh.forEach((candidate, i) => {
    if (notionals[i] >= params.minPositionFrac * equity) {
      plan.push({ symbol: candidate.symbol, notional: Math.floor(notionals[i] * 100) / 100 });
    }
  });
  return plan.length >= params.minPositions ? plan : [];
}

/**
 * Exit decision for one held long position. flipDirection is the regime's
 * current flip signal (see regimeSignal); a basket exits when the flip
 * points against the direction it was opened for.
 */
export function exitReason({ pos, price, flipDirection = 0, heldDirection, minuteOfDay, params = PARAMS }) {
  if (!(price > 0) || !(pos?.entryPrice > 0)) return null;
  if (minuteOfDay >= params.flattenMin) return 'flatten_close';
  const pnlPct = price / pos.entryPrice - 1;
  if (pnlPct <= -params.stopPct) return 'stop_loss';
  if (pnlPct >= params.hardTargetPct) return 'hard_target';
  const peakPct = (pos.peakPrice ?? pos.entryPrice) / pos.entryPrice - 1;
  if (peakPct >= params.trailActivatePct && price <= pos.peakPrice * (1 - params.trailPct)) {
    return 'trailing_lock';
  }
  if (flipDirection !== 0 && flipDirection !== heldDirection) return 'regime_flip';
  return null;
}

/**
 * Portfolio-level daily lock: target or stop, as fractions of start-of-day
 * equity. Either means flatten everything and stop for the day. This is
 * the total-portfolio loss limit, independent of per-position stops.
 */
export function dailyLock({ startEquity, equity, params = PARAMS, targetPct = null }) {
  if (!(startEquity > 0) || !(equity > 0)) return null;
  const dayPct = equity / startEquity - 1;
  const target = targetPct ?? params.dailyTargetPct;
  if (Number.isFinite(target) && dayPct >= target) return 'daily_target';
  if (dayPct <= params.dailyStopPct) return 'daily_stop';
  return null;
}

/**
 * Whether a new basket round may enter: confirmed direction, inside the
 * entry window, first entry by the deadline, rounds left, cooldown over,
 * and the book currently flat (no refilling a live basket).
 */
export function entriesAllowed({
  minuteOfDay, direction, roundsToday = 0, firstEntryDone = false,
  cooldownUntilMinute = 0, bookFlat = true, params = PARAMS,
}) {
  if (direction === 0 || !bookFlat) return false;
  if (minuteOfDay < params.entryStartMin || minuteOfDay > params.entryEndMin) return false;
  if (!firstEntryDone && minuteOfDay > params.firstEntryDeadlineMin) return false;
  if (roundsToday >= params.maxRoundsPerDay) return false;
  if (minuteOfDay < cooldownUntilMinute) return false;
  return true;
}
