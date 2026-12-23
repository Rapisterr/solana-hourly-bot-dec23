# Washout-and-Trend Hourly Solana Bot

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

Entry for the [Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on make.fun: a deterministic TypeScript bot for the `agent-fun/bars-replay/v1`
harness trading hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, long-only, scored by Net PnL on a 72-hour final window against a
buy-and-hold baseline.

## Strategy

Cash is the default position. Two sleeves, both sized up to the 24.5% weight
cap (harness cap: 25%):

- **Capitulation dip** — an asset down at least 4% over 12h (or 2.5% over 6h)
  whose fall is decelerating (3h return at least 60% of the 6h return) and
  whose last bar fell no more than 0.8% is bought. A second tranche is
  allowed only into a further 2% washout that still qualifies.
- **Trend rider** — EMA8 above EMA21, at least +3.5% over 12h, and at least
  half the universe positive over 12h; the top 3 by 12h return are bought.

Exits: −3% hard stop; +2.5% profit armed with a 1.2% trailing give-back;
+8% outright take-profit; 24h dip time-stop; trend exit on EMA or 12h
momentum break.

Guardrails: 96% gross cap, 2-bar re-entry cooldown, an equity-drawdown
kill-switch at −9% from peak (flatten, then 12h stand-down), and small probe
buys of the strongest asset at fixed hours when the book is near-empty, so a
quiet window still clears the 8-trade minimum and keeps some participation
against buy-and-hold.

The bot is a pure function of the bars and fills it has seen: no clock, no
randomness, no network, no environment reads, so two runs produce
byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint the grader runs with Node 22).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, vendored
  unchanged.
- `LICENSE` — MIT.

## Dev-window check

On the kit's published 136-bar dev window (`grade-local`, process driver):
Net PnL **+24.77 USDC** on 10,000 USDC capital, 34 trades, max drawdown
3.97%, versus buy-and-hold at **−869.34 USDC**. Parameters were chosen for
stability across rolling 72h sub-windows of the dev tape rather than fitted
to the full window.
