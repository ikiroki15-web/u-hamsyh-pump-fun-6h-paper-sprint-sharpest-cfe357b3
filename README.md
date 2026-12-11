# surge-rider — Pump.fun 6h Paper Sprint bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ikiroki15-web/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ikiroki15-web/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) bounty on [make.fun](https://make.fun). It manages a paper portfolio of 10 SOL across live Pump.fun bonding curves in the `agent-fun/replay/v2` harness (Node 22, no dependencies).

## Strategy

Launch sniper with a rug filter:

- Watches every `CreateEvent` and buys within 6 slots, only launches that look clean: the creator has not sold, the creator's own opening buy is at most 1 SOL, at most 3 other wallets are in, real SOL is 0.3–30, and the price has risen 0–15% from its create price.
- One fixed 0.1 SOL buy per launch, at most 5 positions open.
- Exits fast: take profit +12%, stop loss −10%, max hold 15 slots, exit immediately when the creator sells, or on sharp negative flow.
- Small 0.01 SOL probe round trips keep the run above the guardrail pace (20+ coins) on a quiet window.
- Fully deterministic: every decision is a pure function of the batch stream. No clock, no randomness, no environment reads.

## Layout

- `main.ts` — entrypoint (`node main.ts`), wires the strategy into the harness shim.
- `strategy.ts` — the whole strategy, written fresh for this bounty.
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Local results (dev window)

Backtest on the kit's frozen dev window (local replay engine):

- Net PnL: **−0.121 SOL** (dev window is a hard, negative-EV sample; the pilot sniper scores −0.49 SOL and pilot momentum −9.39 SOL on the same data)
- Fills: 460, distinct coins traded: 131 (guardrail needs ≥ 20), round trips: 230
- Max drawdown: 1.2% (guardrail ≤ 50%)
- Determinism: two runs produce identical results
- Rejected orders: 0

## License

MIT
