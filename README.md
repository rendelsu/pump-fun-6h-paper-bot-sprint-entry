# pump-fun-6h-paper-bot-sprint-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rendelsu/pump-fun-6h-paper-bot-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rendelsu/pump-fun-6h-paper-bot-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Selective early-momentum paper bot for pump.fun's 6h replay. It watches each new bonding curve's tape and buys only when several distinct wallets push net SOL in while the price grinds up near its recent high, starting small (0.05 SOL) and pyramiding into strength. Every position exits on a stop-loss, a trailing stop, or a hard time limit, and positions are valued by the curve's real constant-product sell quote, never by a linear mark. A probe pacer keeps the run above the 20-coin / 0.01-SOL round-trip guardrail. Fully deterministic: no clock, environment, or Math.random — only the seed in the hello message. Local backtest on the kit dev window (24h, 2–3 Nov 2026): 130 round trips, 29 wins, net -0.193 SOL, max drawdown 3.3%, 127 distinct coins.

## Run it

```sh
node main.ts  # speaks agent-fun/replay/v2 on stdin/stdout; run under the make.fun harness
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=rkkz4bh8&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
