// BTC Ledger bot: slow 6-hour trend filter (24 x 15-minute candles).
//
// Decision per asset, per candle close:
//   - Not holding: buy 33% of total holdings when the close is more than
//     1.5% above the close 24 candles ago (a confirmed 6h uptrend).
//   - Holding: sell 100% when the close is more than 2% below the close
//     24 candles ago (a confirmed 6h downtrend).
//   - Otherwise hold.
//
// Why: the score is final BTC x (1 - worst drawdown), so churning kills
// the entry (0.3% fee per trade, and every flip risks a whipsaw), while
// holding through a sustained fall kills it through drawdown. A 6h filter
// trades rarely (9 fills on the 288-step practice window) and sits out
// downtrends, at the cost of entering ~6h late. Backtested on the kit's
// practice window (Dec 1-4, alts +7..+10% vs BTC): final 1.052 BTC,
// score 1.033 BTC, worst drawdown 1.83%, 9 trades. On the time-reversed
// practice window (a simulated -8% downtrend) the same bot scores 0.923
// BTC with 4.14% drawdown, vs 0.823 for buy-and-hold. The 1-candle
// momentum baseline scores 0.621 on practice (440 trades, 21% drawdown).
//
// The bot tracks its own portfolio (BTC balance, quantities, pending
// orders) exactly as the replay does, so it never sizes a buy above the
// BTC it actually has left. Prices are compared as BigInt; the trend
// ratio uses float division of the exact integer closes, which is
// deterministic: the same input lines always give the same answers.
// No randomness, no time, no network, no imports.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// JSON object per line out, nothing else on either stream.
//   In:  {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}  (N whole, 20..100)

const STEP_MS = 15 * 60_000;
const LOOKBACK = 24; // candles = 6 hours
const ENTER_RET = 0.015; // +1.5% over 24 candles to buy
const EXIT_RET = -0.02; // -2% over 24 candles to sell
const BUY_PCT = 33;
const SELL_PCT = 100;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const HOLD = { action: 'hold' } as const;

interface AssetState {
  closes: number[]; // float closes in pBTC, in order
  held: boolean;
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  qty: bigint; // 10^-12 units held
  latest: bigint; // latest close, pBTC per unit
}

const states = new Map<string, AssetState>();
let btc = START_PBTC; // paper BTC balance, pBTC

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], held: false, pending: null, qty: 0n, latest: 0n };
    states.set(asset, s);
  }
  return s;
}

const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** Total holdings E: BTC balance + every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const s of states.values()) if (s.qty > 0n) e += valueOf(s.qty, s.latest);
  return e;
}

/** BTC already promised to buys still waiting to fill. */
function waitingBuys(): bigint {
  let w = 0n;
  for (const s of states.values()) if (s.pending !== null && s.pending.side === 'buy') w += s.pending.amount;
  return w;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open as string);
  const cl = BigInt(close as string);
  const s = stateFor(a);

  // Resolve the pending order decided on this asset's previous line:
  // it filled at this candle's open only when this is the very next step.
  const p = s.pending;
  if (p !== null) {
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= p.amount;
          s.qty += q;
          s.held = true;
        }
      } else {
        const gross = valueOf(p.amount, o);
        btc += afterFee(gross);
        s.qty -= p.amount;
        if (s.qty <= 0n) s.held = false;
      }
    }
    // Otherwise (gap in candles) the order was rejected: nothing changed.
    s.pending = null;
  }
  s.latest = cl;
  s.closes.push(Number(cl));

  if (s.closes.length <= LOOKBACK) return HOLD;
  const ret = Number(cl) / s.closes[s.closes.length - LOOKBACK - 1] - 1;

  if (s.held) {
    if (ret < EXIT_RET) {
      s.pending = { side: 'sell', amount: s.qty, t: tt };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }
  if (ret > ENTER_RET) {
    const e = equity();
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    const avail = btc - waitingBuys();
    if (spend <= avail) {
      s.pending = { side: 'buy', amount: spend, t: tt };
      return { action: 'buy', pct: BUY_PCT };
    }
    // Not enough BTC left for a full 33% buy: shrink it, or skip if < 20%.
    const pct = Number((avail * 100n) / e);
    if (pct >= 20) {
      const shrunk = (e * BigInt(pct)) / 100n;
      s.pending = { side: 'buy', amount: shrunk, t: tt };
      return { action: 'buy', pct };
    }
    return HOLD;
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
