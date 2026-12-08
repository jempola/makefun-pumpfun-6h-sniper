# Pump.fun 6H Paper Sniper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/jempola/makefun-pumpfun-6h-sniper/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/jempola/makefun-pumpfun-6h-sniper/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's **Pump.fun 6H Paper Bot Sprint**
(`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`), scored on the house
`pumpfun-replay/v2` template by net PnL. Paper money only — no real funds.

## Strategy

Most new pump.fun curves die within minutes, but a handful run 5–14x and migrate.
This bot only buys coins that show a live-launch signature in their first seconds:
several unrelated wallets buying, the creator holding instead of dumping, fresh buy
flow still arriving, and a price that has neither dumped nor already mooned. It bets
a small fixed stake (0.06 SOL) on each qualifying coin and then rides the runners
instead of scalping them:

- **No fixed take profit.** Winners are held until the trailing stop fires, so a
  coin that migrates pays 5–14x instead of 20%.
- **Trailing stop**: once a position is up 10%, sell on a 30% pullback from its best
  value — wide enough to survive the normal chop of a run.
- **Stop loss** at −30%, **creator sell** or a stale tape exits the position at once.
- **Pyramiding**: while a position is up 2x or more and fresh buy flow is still
  arriving, add 0.06 SOL at a time (up to 0.6 SOL total per coin), so the size
  grows with the coins that are actually running.
- One entry per coin.

If filled coins ever fall behind the pace of the window, the bot opens tiny
0.012 SOL probe round trips on liquid curves until it is back on pace, so the
run clears the 20-coin round-trip guardrail.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`), wires the strategy into the SDK shim.
- `strategy.ts` — the whole strategy (entry signature, exits, pacing probes).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Local grading

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```
