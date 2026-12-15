# Pump.fun 6H Paper Trading Sprint entry

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/toirant/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-repo/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/toirant/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-repo/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the make.fun pumpfun-replay/v2 harness
(10 SOL paper capital, max 5 open positions, orders capped at 1% of a curve's
real SOL reserves, ranked by net PnL on six hours of forward chain data).

## Strategy

Confirmed early flow, small stakes, bank-and-ride exits:

- **Entry.** A young coin (created within ~900 slots) whose price is already
  1.45x-3x its create price, with real reserves of 2.2-16 SOL, at least 8
  trades and 4 distinct buyers in the last 400 slots, at least 75% of window
  SOL flow on the buy side, small recent sells, and no single wallet making
  up more than 45% of the bid. One entry per coin, at most one entry per
  80 slots, ranked by buyer breadth and buy dominance.
- **Sizing.** 0.015-0.03 SOL per coin, scaled to 0.9% of real reserves so the
  order stays under the harness size cap. Every stake clears the 0.01 SOL
  round-trip guardrail bar.
- **Exits.** Sell half at +60% estimated value and ride the rest behind a
  trailing stop (exit at 72% of peak); before banking, a 25% trailing stop
  arms at +25%. Hard stop at -15%, exit if the creator sells, if window buy
  share collapses to 35% or less, after 1,200 slots with nothing to show, or
  after 2,200 slots regardless.
- **Guardrail pacing.** Entries are paced against elapsed slots (target ~48
  round trips over the window). Falling behind relaxes the entry filter in
  two steps, down to small 0.0102+ SOL probes, so the 20-coin minimum stays
  reachable in a quiet window; running ahead of pace pauses entries so extra
  trades do not just pay fees. With at most 5 positions of <= 0.03 SOL
  against 10 SOL, the 50% max-drawdown guardrail has enormous headroom.
- **Determinism.** No clock, network, randomness, or environment reads; ties
  break on the mint string. The two grader executions reproduce byte for byte.

## Local grade (dev window, honest)

`grade-local --driver process --worktree` on the kit dev dataset
(128,058 events), two executions reproduced byte for byte:

- Net PnL: **-0.043 SOL** (return -0.43%; 90% interval -0.124 .. +0.043 SOL)
- 60 fills over 29 coins, 29 round trips, win rate 13.8%, max drawdown 0.84%
- Guardrails met on dev (29 coins with a >= 0.01 SOL round trip)
- Top 3 coins made 98% of the gains; without them net PnL is -0.11 SOL

The dev score is negative: on this window the strategy roughly breaks even
before the runner tail, and the final is a fresh six-hour window. This is a
small-stake lottery ticket on a runner appearing and being caught, not a
proven edge.

## Layout

- `main.ts` — the bot (Node 22, no dependencies, no build step)
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored as instructed
- `.makefun/owner.json` — entry ownership
- `LICENSE` — MIT
