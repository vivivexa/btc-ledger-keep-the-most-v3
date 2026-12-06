# Ledger RS — Regime-Switch Selective Ride v3

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/vivivexa/btc-ledger-keep-the-most-v3/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/vivivexa/btc-ledger-keep-the-most-v3/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A paper-money trading bot for the make.fun BTC Ledger bounty
(`agent-fun/btc-ledger/v1`). Simulation only: it starts with 1 BTC
of paper money, trades ETH, SOL and RAY against BTC on 15-minute
candles, pays the modelled 0.3% fee per trade, and is scored on
final BTC times one minus its worst drawdown. No real money, no
network, no wall clock, no randomness: the same candles always
produce the same decisions.

## How it decides

- Buys the 24-hour momentum leader at 88% only on a strong, fresh
  trend that is clearly ahead of the three-asset basket; when
  overall breadth is weak, the entry must also clear a
  volatility-scaled z gate (regime switch).
- When two assets trend together, splits the position 55/35 across
  both instead of betting on one.
- Rides winners behind a 9% trailing stop that tightens with
  profit, banks half the position at +5%, adds once at +4%, and
  exits on a −2.5% hard stop, momentum collapse, or rotation to a
  stronger leader.
- Protects the equity curve with an equity lock (flatten 1% below
  a peak above 1.05 BTC) and a late-window bank (flatten at
  ≥1.04 BTC from step 240), caps entries at three per window, and
  always makes the one guarantee trade prize eligibility requires.

See [STRATEGY.md](STRATEGY.md) for the full reasoning and the
paired backtest evidence against the previous version.

## Running it

`main.ts` is a single self-contained file for Node 22+ (TypeScript
type stripping, no dependencies, no imports beyond `node:readline`).
It speaks the btc-ledger/v1 line protocol: one JSON candle line in
on stdin, one JSON decision line out on stdout.

```sh
node main.ts < candles.ndjson
```

## Licence

MIT — see [LICENSE](LICENSE).
