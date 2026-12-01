# makefun-btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/axitvideos/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/axitvideos/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A BTC scalping bot for make.fun's bars-replay/v1 race: long-only, no leverage, trading CBBTC/USDC on 1-minute bars in 10%-of-equity steps — an EMA(20) slow target with a trailing peak/trough swing layer. Dev window: +13.20 USDC net PnL after all fees on 1,000 USDC across 1,440 bars, 107 trades, deterministic (byte-identical action logs across runs).

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay/v1 protocol on stdin/stdout: one `hello`, one `batch` per closed 1-minute bar, `done` at the end; one `reply` per batch carrying at most one order. Standard library only, no dependencies, no network, no clock, no randomness — two runs on the same bars produce byte-identical action logs.

## Strategy

Stay mostly long, trimming into strength and adding on dips:

- **Slow target** from price vs EMA(20) of closes: 40+ bps below the EMA → 100% long; 40+ bps above → 50% long; inside the band → 90% long.
- **Swing adjustment** (±30% in 10% steps): a 12 bps rally off the trailing trough trims 10%; a 12 bps dip off the trailing peak adds 10%.
- One 10% step toward the target per batch. Every trade is at least the 100 USDC minimum notional; max slippage 100 bps.

The design is shaped by the race's costs (a full-size round trip is ~26 bps in fees, slippage and impact) and its guardrail (≥20 filled orders on the 4-hour race window): 10% slices keep impact small, and the swing layer keeps the bot trading often enough to clear the bar.

## Local results (kit grade-local, dev window, 1,440 bars)

- Net PnL: **+13.204477 USDC** after all fees, slippage and impact (buy-and-hold on the same window: +25.32 with 1 trade; EMA-cross baseline: −74.32; RSI-Bollinger baseline: −13.57)
- Trades: 107 · Max drawdown: 2.64% · Deterministic: yes (L1 reproduced, action log byte-identical across runs)
- Rolling 240-bar windows (the race length): median net PnL +2.04 USDC, positive in 57% of windows, ≥20 trades in 88% of windows.

## Files

- `main.ts` — the bot (the entrypoint)
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=57bn8c8j&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
