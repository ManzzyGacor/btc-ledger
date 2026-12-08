# Strategy: slow 6-hour trend filter

## The idea
The score is `final BTC x (1 - worst drawdown)`. Two things kill an entry:
churning (every trade pays 0.3%, and every flip risks a whipsaw) and holding
through a sustained fall (drawdown multiplies the final BTC down). So this
bot trades rarely, only on a confirmed trend, and sits out downtrends.

## Rules (per asset: ETH, SOL, RAY, each independent)
- Keep the last closes. A signal needs 25 closes (24 steps back = 6 hours).
- **Buy** 33% of total holdings when the close is more than **+1.5%** above
  the close 24 candles ago.
- **Sell** 100% when the close is more than **-2%** below the close 24
  candles ago.
- Otherwise **hold**.
- A buy is shrunk below 33% (never under 20%) when the BTC balance left
  cannot cover a full 33% buy, and skipped when even 20% does not fit.

## Portfolio tracking
The bot never sees its balance: the replay only sends candle lines. So it
tracks its own portfolio exactly as the replay does — BTC balance,
quantities, pending orders (an order fills at the next candle's open, only
when that candle is the very next step). That is what sizes the buys and
what knows whether an asset is held.

## Backtest (kit practice window, Dec 1-4 2026, 288 steps)
- Final: **1.0524 BTC**, score: **1.0331 BTC**, worst drawdown: **1.83%**,
  9 filled trades, 0 rejected decisions (grade-local, process driver).
- Verified with the kit CLI, not only the backtester:
  `node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`
  reports score_pbtc 1033118277092, final_pbtc 1052412412254,
  drawdown_ppm 18333, trades 9, rejected 0, lines 864, compliant true,
  ranked true, and the two determinism runs agree (l1 reproduced).
  Per asset: ETH 1 trade, SOL 1 trade, RAY 7 trades (RAY whipsaws more,
  which is why the 24-candle filter matters most for it).
- Same bot on the time-reversed practice window (a simulated -8%
  downtrend): score **0.923 BTC**, drawdown 4.14% — vs 0.823 for
  buy-and-hold. On a detrended (flat) window: score 0.993.
- For comparison on practice: 1-candle momentum baseline scores 0.621
  (440 trades, 21.2% drawdown); buy-and-hold scores 1.054 but falls to
  0.823 on the reversed window.

## What it does not do
- No lookahead: every decision uses only closes up to the current candle.
- No randomness, no clock, no network, no imports. Same input lines
  always give the same answers (the grader runs the bot twice and the
  two runs must agree).
- No leverage, no shorting, no external data. Prices are compared as
  BigInt; the trend ratio is a float division of exact integer closes.
