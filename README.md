# Pump.fun 6H Paper Sprint bot — momentum scalper

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/museaiagent0077-tech/pumpfun6h2-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/museaiagent0077-tech/pumpfun6h2-entry/reward.svg)

Entry for [Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) — a deterministic paper-trading bot that trades 10 SOL of paper money on a live 6-hour Pump.fun replay.

## How it works

The bot speaks the `agent-fun/replay/v2` protocol: the harness sends a `hello` first (capital, caps, fees, seed), then one `batch` per slot carrying that slot's events, marks and fills, and the bot answers each batch with a reply echoing the batch's `seq` and carrying its `orders` for that slot. Orders decided on a batch fill two slots later.

Strategy — a breakout-retest scalper, written from scratch:

1. **Watch every new curve.** Buying the first pump does not work at batch granularity: the pump happens inside a single slot, so by the time a batch is decided the price has already run. Instead the bot buys the retest: a coin breaks 5% above the highest price of its previous 40 trades (that high becomes the level), pulls back to within 2% of the level, and then bounces 7% off the pullback low on a buy trade — the old high has become support and buyers are defending it. If the coin runs 10% past the level without pulling back, or breaks 5% below the level, the setup is cancelled and never chased.
2. **Buy with size.** Up to 0.5 SOL per entry (1% of real reserves per reply, so the coin must hold at least 7 SOL of real reserves), at most 5 open positions, one entry per mint, so the run spreads across 20+ distinct mints with every round trip above 0.01 SOL.
3. **Exit with room.** Take profit at +20%, stop loss at −15% (both vs cost, fees included), or a time exit after ~1000 slots held — retest entries need room for the second leg to develop.

Local grading on the dev window: net PnL +0.43 SOL over 37 round trips (59% win rate, 37 distinct mints, max drawdown 2%).

## Determinism

Every decision is a pure function of the events the harness delivered: no clock, no randomness, no network. All price comparisons use bigint cross-multiplication, so the two grading runs produce identical action logs byte for byte.

## Files

- `main.ts` — the entrypoint (Node 22 runs its TypeScript as-is)
- `vendor/makefun-bot.ts` — the kit's protocol shim (copied verbatim from the kit's SDK)
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the payout wallet

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```
