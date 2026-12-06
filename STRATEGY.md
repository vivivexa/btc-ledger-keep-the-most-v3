# Strategy — Ledger RS: Regime-Switch Selective Ride v3

## The problem this version attacks

The bounty pays only the top 3 of thousands of entries, and the final
window (11–14 Dec 2026) is unseen, so the bot is built to maximise
the probability of a top-3 finish across market regimes rather than
to win one particular window. The score, final BTC times one minus
the worst drawdown, punishes both sitting out a rising market and
churning through a falling one. Diagnosis of the previous version
showed the main leak in rising windows was late, rotating entries:
waiting for a full 96-candle signal, then trading in and out as the
leadership changed, paying the 0.3% fee each time and stacking
drawdown. In falling windows the previous version was already
strong precisely because it was selective.

## Entry: two tiers, switched by regime

Every decision is made from 15-minute closes quoted in BTC for ETH,
SOL and RAY. Momentum m96 is the 96-candle (24 h) return; the basket
is the mean m96 of the three assets.

- **Tier B (selective leader).** The m96 leader is bought at 88% of
  equity only when m96 clears +4% (scaled by a gate multiplier,
  below), the leader is at least 3 points ahead of the basket, the
  close is a fresh 48-candle high, and 16-candle momentum is not
  below −0.2%. When basket breadth is weak (basket m96 below +2%),
  the entry must additionally clear a volatility-scaled gate:
  z = m96 / (σ96·√96) ≥ 2.0, where σ96 is the standard deviation of
  15-minute log returns. This regime switch is the core change: in
  strong breadth, raw momentum is trusted; in weak breadth, only
  statistically decisive trends are taken, which keeps the bot out
  of the choppy marginal entries that bled fees and drawdown before.
- **Basket tier.** If Tier B's inner checks fail but the leader
  clears +4% and a second asset is also trending (m96 ≥ +3.5%), the
  position is split: 55% into the leader, then 35% into the second
  asset on its next line. Breadth is evidence the move is real, so
  the bot participates without betting everything on one asset.

Anti-churn rules wrap both tiers: at most 3 entries per window
(unless a fresh m96 ≥ +8% exceptional trend appears), a 6-step
cooldown after exits (2 steps after a rotation exit), no re-entry
into an asset below its previous exit peak unless m96 ≥ +5%, and a
gate multiplier that rises with each losing exit (×1.6 per failure,
capped ×3) and late in the window (×1.3 after step 260). No entries
after step 278.

## Holding: banked ride

Positions ride behind a 9% trailing stop on the peak close, which
tightens as profit grows (down to a 3% floor once unrealised gain
passes +6%). At +5% unrealised, half the position is banked once —
sold into BTC, which both locks in final BTC and shrinks the
drawdown the remainder can cause; the banked remainder rides a
tighter 3.5% trail. One add-on of 25% is allowed at +4% on a fresh
24-candle high. Exits also fire on a −2.5% hard stop, on 48-candle
momentum below −1.5%, or on rotation: another asset's 48-candle
momentum beating the held asset's by more than 3 points while the
held asset stalls below +1% (before step 250).

## Equity protection

- **Equity lock.** If mirror equity has peaked above 1.05 BTC and
  falls 1% from that peak, everything is flattened and entries are
  locked for 20 steps.
- **Late bank.** From step 240, equity at or above 1.04 BTC is
  flattened and no further entries are taken: near the end, keeping
  a good score beats risking it.
- **Guarantee trade.** If nothing has traded by step 250, 20% is
  bought in ETH and sold two steps later, so the entry always has
  the one filled trade prize eligibility requires.

## Accounting

The bot mirrors the engine's exact integer accounting in BigInt:
total holdings E, buy spend floor(E·N/100) rejected above free cash,
fills at the next candle's open with the 0.3% fee floored the same
way, sell quantities from the latest close capped at the position.
Decisions therefore use the same numbers the grader will.

## Validation (coordinator's paired backtests)

Exact integer replica of the btc-ledger/v1 engine, validated against
the official grader on the practice window. Paired multi-window
backtests over 477 disjoint 72-hour historical windows, same windows
for v2 and v3, fee-aware:

- Top-3 proxy pass rate: **v3 0.449 vs v2 0.413** (proxy bars by
  regime: score ≥ 1.03 in up windows, ≥ 1.01 in mild, ≥ 0.995 in
  down). v3 improves or matches v2 in every regime.
- Drawdown tail: **DD95 6.09% vs v2 6.27%**; down-regime median not
  worse than v2.
- Robustness: 2,862 overlapping windows, proxy **0.443 vs 0.415**;
  parameter sensitivity ±20% leaves the proxy in a flat band, so
  the result is not a knife-edge fit.
- Practice (dev) window: **score 1.025589** (final BTC 1.039480,
  drawdown 1.3363%, 6 trades) vs v2 1.013151. Dev does not decide
  places; it is reported because the paired gate required a clear
  dev margin as well.

The honest caveat: with only three paid places and an unseen final
window, no version of this strategy is likely to win outright; v3
is built to be strictly better than v2 in expectation across
regimes — capturing more of rising and mild windows while keeping
v2's down-window discipline and a thinner drawdown tail.
