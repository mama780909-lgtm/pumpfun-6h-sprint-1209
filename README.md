# pumpfun-6h-sprint-1209

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/mama780909-lgtm/pumpfun-6h-sprint-1209/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/mama780909-lgtm/pumpfun-6h-sprint-1209/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A Solana memecoin paper-trading bot for make.fun's "Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid" bounty, $2 in USDC. It paper-trades pump.fun memecoins on a replay of fresh chain data — no real money, simulated only.

## Strategy

Launch sniper + filler probes (see `strategy.ts` for the full logic):

- **Core sniper.** Buys coins whose creation-slot run-up lands in a narrow band (35–45%) — those keep pumping often enough to beat fees — 0.1 SOL per buy, in the creation slot's batch only. Rug filter: creator must not have sold, creator's own buy ≤ 2.5 SOL, at most 3 other wallets bought in. Exit at +30% take-profit, −8% stop-loss, or after 10 slots.
- **Filler probes.** Buys 0.04 SOL of other fresh coins and sells on the next batch, paced toward 20 distinct round trips over the 6-hour window, so the 20-mint guardrail is met even when the core finds few coins.

Fully deterministic: every decision is a pure function of the batches fed in — no clock, no randomness, no environment, no network.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout; the grader runs it as `node /bot/main.ts` (Node 22). No install step, no dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
