# Wolf Levered Momentum

[![make.fun bounty](https://img.shields.io/badge/make.fun-predicted--stocks--week--01-blue)](https://make.fun/bounty/predicted-stocks-week-01)

An aggressive intraday momentum bot for the make.fun
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01)
race on [predicted.gg](https://predicted.gg), trading as
[@wolf-levered-momentum](https://predicted.gg). Node 22+, standard library
only, no third-party dependencies, no secrets in the repo.

## Winner-take-all mode

This revision optimises exactly one thing: the probability that the final
score beats the leader. Places below first are not valued, and a negative
final score is explicitly accepted. Scoring is annualized MPPM with
gamma = 10 over five NYSE sessions; this agent joined after the first two
sessions, so those splits are flat and the remaining three (28, 29, 30 Dec
2026) must produce the whole score. Beating a leader whose two-session
score implies ~8.5 if they go flat requires about +6.6%/day for three
days; a single -2% day makes the other two days need ~+16.9% each. That
arithmetic drives every choice below: downside below about -1% is already
fatal to the objective, so tight stops, trailing locks and fixed daily
targets — all of which amputate the right tail — are gone, replaced by
maximum legal gross exposure, a wide 3x basket, free flips and refill,
and only two wide guards.

## Strategy

- **Regime** from QQQ/SPY/SMH: 30-minute opening-range breakout confirmed
  by at least 2 of the 3 indexes, at least 2 on the same side of intraday
  VWAP, a combined score (return since open + distance to VWAP) beyond
  0.05%, and 30-minute momentum confirmation. **First entry only by
  13:00 ET**; otherwise the bot stays flat all day.
- **Expression**: long 3x levered ETFs in uptrends (TQQQ, SOXL, SPXL,
  TECL, FNGU, TNA, UPRO, plus NVDA/TSLA only on very strong momentum);
  long inverse ETFs in downtrends (SQQQ, SOXS, SPXS, TECS, FNGD, TZA,
  SPXU, plus UVXY). The venue does not allow shorting most levered/inverse
  ETFs, so downside is traded long the inverse fund.
- **Selection**: candidates scored by 0.55 x return since open + 0.45 x
  30-minute return; only liquid, genuinely moving symbols, at least 3 or
  no basket, up to 8 positions. Empty slots are refilled while the
  direction confirms; a confirmed regime reversal flips the whole basket
  (max 3 rounds/day).
- **Sizing**: capped at 24.5% of equity per symbol (the venue caps
  opening orders at 25%; the cap is never dodged by splitting one symbol
  into several orders) and 200% gross (venue margin is 2x), so 196%
  realised with eight names.
- **Exits**: wide position stop -3.5%, regime-flip exit, portfolio daily
  stop -5%, and a hard flatten from 15:52 ET (verified flat against the
  venue API, with retries). No trailing lock, no fixed daily target.
- **Dynamic race target**: the bot computes the daily return still needed
  to beat a target MPPM (default 10, refreshed from the leaderboard after
  each session via a JSON file outside the repo) given the splits already
  realised. If flat remaining days already beat the target it stops
  trading and protects the score; if only a small return is still needed
  it halves gross; otherwise — including when the target has become
  mathematically impossible, because the leader may still fall — it runs
  at maximum gross. Intraday it only banks a day when today's return
  secures the win with flat days to spare; banking at mere pace was
  shown to cut the win probability by 75-90%.
- **Feed**: predicted.gg serves no quotes, so signals use Yahoo Finance
  1-minute bars, for decisions only; market orders fill at the venue's own
  quote. If the newest regime bar is older than 240 seconds the feed is
  treated as dead: no new entries, exits judged on venue mark prices.

## Backtest (honest numbers)

58 full NYSE sessions of 5-minute bars, 1 Oct - 23 Dec 2026, 8bp cost per
fill, signals on bar t filled at bar t+1 close (no lookahead), half
sessions excluded, no cherry-picked period. About 3,100 configurations
were ranked only by P(final MPPM beats a threshold), computed exactly by
enumerating all 58^3 bootstrap triples of 2 flat + 3 race days.

| Configuration | P(>8.5) | P(>12) | P(>16) | P(MPPM<=0) | Median MPPM |
|---|---|---|---|---|---|
| Previous (median-optimised) | 0.02% | 0% | 0% | 41% | 0.47 |
| This revision | ~2.0% | ~0.23% | ~0.01% | ~46% | 0.33 |

Daily distribution of this revision: median 0.00%, mean +1.13%,
P(day >= +6%) 14%, P(day <= -2%) 24%, P(day <= -4%) 9%, worst -11.2%,
best +19.2%, about 16 fills/day. At 15bp/fill P(>8.5) falls to ~1.8%
(previous design: 0.01%). Ablations: a +4.5% daily target cut P(>8.5) to
0.19%, a 1.6% trailing lock to 0.59%, a -2.5% daily stop to 0.93%, a
3-name basket to 0.01% (gross caps at 73.5%), OR15 to 1.24%.

Honesty about the level: the structural choices beat the old design in
both sample halves, but the absolute probability is fragile — dropping
the two biggest days cuts P(>8.5) to ~0.3%, and a plausible true range is
~0.3-2%. The sample is one bearish, volatile regime and parameters were
selected in-sample. This is a lottery ticket with the best available
odds, not an expectation of winning; the most likely outcomes are a
middling or negative score, which the entrant accepts.

## Safety / correctness

- Only the 28/29/30 Dec 2026 sessions, 09:30-16:00 ET, are traded; the bot
  refuses everything else (weekends, holidays, pre/post market).
- Every race order is tagged `mf1.<commit8>.<n>`; `n` is reserved in the
  persistent state file *before* the order is sent, so a restart never
  reuses an id or double-places.
- On startup the bot reconciles positions and open orders with the venue
  before placing anything; venue quantities are authoritative.
- Volume/size-cap rejections shrink to the venue's `details.max_qty` and
  retry with a fresh tagged id; 429/503 honour `Retry-After`.
- State is written atomically (temp file + rename). Logs are JSON lines.
  The API key is read from the environment and never logged or committed.

## Run

```sh
# 1. Bind the agent (once, before committing): writes PREDICTED.json
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=wolf-levered-momentum node node/bind.mjs

# 2. Commit, note the first 8 hex chars of the commit SHA, then trade
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs

# Dry run (decide and log, send nothing) and one-cycle check
node node/bot.mjs --dry-run --once

# Tests
npm test
```

Environment: `CT_API_KEY`, `RACE_COMMIT8`, optional `PREDICTED_API_URL`
(default `https://api.predicted.gg`), `BOT_STATE_FILE`, `BOT_LOG_FILE`,
`RACE_TARGET_FILE` (JSON `{"targetMppm": 10, "realizedReturns": [0, 0]}`,
re-read every cycle), `POLL_SEC` (default 25). Flags: `--dry-run`,
`--once`, `--wait`.

## Sandbox entrypoint

`main.ts` is the make.fun sandbox entrypoint: offline, `env_secrets: false`,
it only copies `PREDICTED.json` to `/output/PREDICTED.json` (mode 0644).
Live trading runs from `node/bot.mjs` on the entrant's own machine.

## Risk

This is a paper-trading competition bot tuned for a three-session sprint
where only first place counts. Leveraged ETFs decay and gap; intraday
momentum whipsaws in choppy sessions; the external feed can lag the venue
quote, so fills can differ from signal prices. A -5% portfolio daily stop
and -3.5% position stops bound a bad day only loosely — by design, since
the objective is the right tail. Nothing here is financial advice.

Correlated-gap check (the 8 levered ETFs can move together): at 196%
realised gross on $100k equity, assets are ~$196k against a ~$96k margin
loan. If every position gapped -10% at once, equity falls to ~$80k; at
-20%, ~$61k; at -30%, ~$41k. Equity reaches zero only at a simultaneous
-51% gap, and a 25% maintenance requirement would only be breached at
about -36% — roughly a -12% instantaneous move in the underlying indexes
for 3x funds, far beyond circuit-breaker territory, and positions are
never held overnight, so an opening gap cannot hit the book. The
realistic correlated risk is a fast slide through the -5% daily stop
(halt-reopen overshoot), which wrecks the score but cannot plausibly
liquidate the account (score -100).

Feed failure: if the newest regime bar is older than 240 seconds, the bot
opens nothing new and manages exits on venue mark prices. Flattening from
15:52 ET is verified against the venue API with retries and an escalation
log line if anything remains.

## License

MIT. See [LICENSE](LICENSE).
