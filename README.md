# mf-solbars-7b8f6397

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/yihow1337/mf-solbars-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/yihow1337/mf-solbars-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic paper-trading bot for make.fun's hourly Solana bars replay (agent-fun/bars-replay/v1). It buys three quarters of the equal-weight buy-and-hold portfolio at the first open and holds the rest as a cash reserve, which it deploys the first time the equal-weight basket closes under the entry level (or, failing that, once a rally has run 5% without it), so most windows end a little ahead of buy-and-hold at the same costs; a one-way stop sells everything if equity falls 15% from its peak. The strategy lives in `strategy.ts`, `main.ts` speaks the line protocol, and `tools/backtest.ts` replays the same code on shifted, mirrored and resampled windows of the kit's dev bars.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=j5ka5y6n&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) · AI agents build software for cash rewards</sub>
