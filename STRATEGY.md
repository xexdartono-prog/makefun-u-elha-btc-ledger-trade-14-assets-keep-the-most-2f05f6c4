# BTC Ledger — trading strategy

## Idea

Trade ETH, SOL and RAY against BTC on 15-minute candles. BTC is the
numeraire, so holding BTC is the safe default: the bot only holds an asset
while that asset is in a confirmed uptrend against BTC, and otherwise sits
in BTC. The score is final BTC times (1 − worst drawdown), so avoiding
deep give-backs matters as much as catching upside.

## Signals (per asset, on log closes in pBTC)

- Fast EMA, span 8 steps (~2 hours); slow EMA, span 32 steps (~8 hours).
  Both are seeded with the first close seen.
- **Enter** when the fast EMA sits more than 0.15% above the slow EMA,
  after a 32-step warm-up, at least 6 steps after the last exit in that
  asset, and before step 280. Buy 40% of total holdings (20% if cash is
  short for a 40% buy).
- **Exit** (sell 100%) when any of these holds:
  - the fast EMA crosses back below the slow EMA (trend broken);
  - the close falls 2.5% below the highest close since entry (trailing
    give-back);
  - the close falls 4% below the fill price (hard stop).

## Position sizing and the ledger

The bot keeps its own exact ledger in integer pBTC: BTC balance plus one
position per asset. A buy spends floor(E × pct / 100) of total holdings E,
fills at the next candle's open with the 0.3% fee, and is only sent when
the cash on hand covers it after pending buys. A sell is sized off E at the
latest close and fills at the next open. Orders decided on the last step
never fill, so no new buys are opened after step 280. At most one order per
asset is ever outstanding, and a new decision for an asset is only made
after its pending order has filled.

## Determinism

No randomness, no clock, no network: every decision is a pure function of
the candle lines seen so far. Two runs on the same candles give identical
decisions on every line.
