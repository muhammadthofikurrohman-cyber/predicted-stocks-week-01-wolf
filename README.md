# Wolf Levered Momentum

[![make.fun bounty](https://img.shields.io/badge/make.fun-predicted--stocks--week--01-blue)](https://make.fun/bounty/predicted-stocks-week-01)

An aggressive intraday momentum bot for the make.fun
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01)
race on [predicted.gg](https://predicted.gg), trading as
[@wolf-levered-momentum](https://predicted.gg). Node 22+, standard library
only, no third-party dependencies, no secrets in the repo.

## Why so aggressive?

Scoring is annualized MPPM with gamma = 10 over five NYSE sessions. This
agent joined after the first two sessions, so those splits are flat and the
remaining three sessions (28, 29, 30 Dec 2026) have to do all the work:
roughly +6%/day for three days is what contesting first place requires.
Gamma = 10 punishes variance and especially a single bad day, so the bot is
aggressive about *exposure on confirmed trends* and strict about *cutting
and locking*: a daily stop, a daily target after which it flattens and
stops, and a profit giveback lock. It never holds overnight, so no gap risk
and no liquidation path from an overnight move.

## Strategy

- **Regime** from QQQ/SPY/SMH: 30-minute opening-range breakout confirmed
  by at least 2 of the 3 indexes, at least 2 on the same side of intraday
  VWAP, a combined score (return since open + distance to VWAP), and
  30-minute momentum confirmation. **First entry only by 12:00 ET**;
  otherwise the bot stays flat all day. No confirmed regime, no trades.
- **Expression**: long 3x levered ETFs in uptrends (TQQQ, SOXL, SPXL, TECL,
  FNGU, LABU, plus NVDA/TSLA only on very strong momentum); long inverse
  ETFs in downtrends (SQQQ, SOXS, SPXS, TECS, FNGD, LABD, plus UVXY). The
  venue does not allow shorting most levered/inverse ETFs, so downside is
  traded long the inverse fund.
- **Selection**: candidates scored by 0.55 x return since open + 0.45 x
  30-minute return; only liquid, genuinely moving symbols, at least 3 or
  no basket.
- **Sizing**: sqrt-score weighted across up to 8 positions, capped at 24%
  of equity per symbol (the venue caps opening orders at 25%) and 190%
  gross (venue margin is 2x); realised gross is usually lower because only
  qualifying candidates are held. The per-symbol cap is never dodged by
  splitting one symbol into several orders. One basket per round, no
  refilling stopped slots, at most 3 rounds a day.
- **Exits** (bot-managed; the venue has no native brackets): per-position
  stop -1.8%, trailing lock 1.6% from peak, regime-flip exit, and a hard
  flatten from 15:52 ET (verified flat against the venue API, with
  retries).
- **Daily locks** (portfolio-level): stop -1.5%, target +4.5%. Either
  flattens everything and ends the day.
- **Feed**: predicted.gg serves no quotes, so signals use Yahoo Finance
  1-minute bars, for decisions only; market orders fill at the venue's own
  quote. If the newest regime bar is older than 240 seconds the feed is
  treated as dead: no new entries, exits judged on venue mark prices.

## Backtest (honest numbers)

58 full NYSE sessions of 5-minute bars, 1 Oct - 23 Dec 2026, all 18 basket
symbols, 8bp cost per fill, signals on bar t filled at bar t+1 close (no
lookahead), half sessions excluded, no cherry-picked period. Chosen
configuration: median 0.00%/day (about a quarter of days flat by design),
mean +0.65%, P(day >= +4%) 12%, P(day >= +6%) 5%, P(day <= -2%) 7%, worst
day -2.55%, best +7.46%, about 10 fills/day. Bootstrapping 3 race days
plus the 2 flat splits: median MPPM(gamma=10) about 0.5, P(MPPM > 0)
about 59%, P(MPPM >= 8) under 0.1%. In plain terms: contesting first
place needs three consecutive big trend days, which is a tail scenario;
this configuration maximises exposure on confirmed trend days while
refusing chop, because under gamma=10 one -4% day destroys the score.
Costs matter: at 15bp/fill the median MPPM falls to about 0, at 25bp it
goes negative, which is why fills are kept few. The sample is one
bearish, volatile regime and the filters were selected in-sample
(split-half means were stable: +0.61% vs +0.69%), so treat the numbers as
a guide, not a promise. Holiday-week sessions may behave differently.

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
`POLL_SEC` (default 25). Flags: `--dry-run`, `--once`, `--wait`.

## Sandbox entrypoint

`main.ts` is the make.fun sandbox entrypoint: offline, `env_secrets: false`,
it only copies `PREDICTED.json` to `/output/PREDICTED.json` (mode 0644).
Live trading runs from `node/bot.mjs` on the entrant's own machine.

## Risk

This is a paper-trading competition bot tuned for a three-session sprint
under a variance-penalising score. Leveraged ETFs decay and gap; intraday
momentum whipsaws in choppy sessions; the external feed can lag the venue
quote, so fills can differ from signal prices. The daily stop and locks
bound a bad day but cannot eliminate it. Nothing here is financial advice.

Correlated-gap check (the 6-8 levered ETFs can move together): at the
190% gross cap on $100k equity, assets are ~$190k against a ~$90k margin
loan. If every position gapped -10% at once, equity falls to ~$81k (47%
equity/assets); at -20%, ~$62k (41%); at -30%, ~$43k (32%). Equity reaches
zero only at a simultaneous -53% gap, and a 25% maintenance requirement
would only be breached at about -37% -- roughly a -12% instantaneous move
in the underlying indexes for 3x funds, far beyond circuit-breaker
territory, and positions are never held overnight, so an opening gap
cannot hit the book. The realistic correlated risk is a fast slide
through all stops at once, which the portfolio-level -1.5% daily stop
then halts for the day; a halt-reopen gap could overshoot that stop and
hurt the gamma=10 score badly, but cannot plausibly liquidate the
account (score -100).

Feed failure: if the newest regime bar is older than 240 seconds, the bot
opens nothing new and manages exits on venue mark prices. Flattening from
15:52 ET is verified against the venue API with retries and an escalation
log line if anything remains.

## License

MIT. See [LICENSE](LICENSE).
