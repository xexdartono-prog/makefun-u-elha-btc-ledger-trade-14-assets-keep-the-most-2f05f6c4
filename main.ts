// BTC Ledger trend bot — Node 22, stdlib only, fully deterministic.
// Reads one JSON candle line per asset on stdin, answers each with one
// JSON decision on stdout. Trades ETH, SOL and RAY quoted in BTC on
// 15-minute candles. Strategy: per-asset fast/slow EMA crossover on log
// closes, entries in tranches, exits on trend break / trailing give-back /
// hard stop. BTC (the numeraire) is the safe default when nothing trends.

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

// --- Tunable strategy parameters -------------------------------------------
const FAST_SPAN = 12; // ~3h of 15-minute candles
const SLOW_SPAN = 48; // ~12h of 15-minute candles
const ENTRY_GAP = 0.0015; // fast must sit 0.15% above slow to enter
const BUY_PCT = 40; // percent of total holdings per entry
const SMALL_BUY_PCT = 20; // fallback when cash is short
const WARMUP_STEPS = 16; // steps before the EMAs are trusted
const EXIT_COOLDOWN_STEPS = 12; // steps to wait after an exit before re-entry
const TRAIL_GIVEBACK = 0.10; // sell after a 10% fall from the peak since entry
const HARD_STOP = 0.10; // sell after a 10% fall from the fill price
const LAST_BUY_STEP = 280; // stop opening new positions near the end
const STEP_MS = 900000;

// --- Ledger (mirrors the grader's exact integer rules) ----------------------
const P_BTC = 1000000000000n; // 1 BTC in pBTC
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;

interface Pending {
  kind: "buy" | "sell";
  spend: bigint; // buy: pBTC committed; sell: unused (0n)
  qty: bigint; // sell: units to sell (1e-12 units); buy: unused (0n)
  t: number; // close time of the step the order was decided on
}

interface AssetState {
  emaFast: number; // on log(close pBTC)
  emaSlow: number;
  seen: number; // candles seen for this asset
  posQty: bigint; // units held, in 1e-12 units
  latestClose: bigint; // pBTC per whole unit
  entryPrice: bigint; // fill price of the current position (open)
  peakPrice: bigint; // highest close since entry
  pending: Pending | null;
  lastExitStep: number;
}

const state = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    emaFast: 0,
    emaSlow: 0,
    seen: 0,
    posQty: 0n,
    latestClose: 0n,
    entryPrice: 0n,
    peakPrice: 0n,
    pending: null,
    lastExitStep: -1000,
  });
}

let btc = P_BTC; // pBTC balance
let stepIndex = -1; // distinct close times seen so far
let prevT = -1;

const alphaFast = 2 / (FAST_SPAN + 1);
const alphaSlow = 2 / (SLOW_SPAN + 1);

function totalHoldings(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    if (s.posQty > 0n && s.latestClose > 0n) {
      e += (s.posQty * s.latestClose) / P_BTC;
    }
  }
  return e;
}

function pendingBuySpend(): bigint {
  let sum = 0n;
  for (const a of ASSETS) {
    const p = state.get(a)!.pending;
    if (p && p.kind === "buy") sum += p.spend;
  }
  return sum;
}

// Apply a pending order for this asset, filled at this candle's open.
function applyFill(a: Asset, open: bigint, t: number): void {
  const s = state.get(a)!;
  const p = s.pending;
  if (!p) return;
  // An order whose asset had no candle at the next step does not fill.
  if (t > p.t + STEP_MS) {
    s.pending = null;
    return;
  }
  if (p.kind === "buy") {
    const qty = ((p.spend * FEE_NUM) / FEE_DEN) * P_BTC / open;
    if (qty > 0n) {
      btc -= p.spend;
      s.posQty += qty;
      s.entryPrice = open;
      s.peakPrice = open;
    }
  } else {
    const qty = p.qty > s.posQty ? s.posQty : p.qty;
    if (qty > 0n) {
      const proceeds = ((qty * open) / P_BTC) * FEE_NUM / FEE_DEN;
      btc += proceeds;
      s.posQty -= qty;
      if (s.posQty === 0n) {
        s.entryPrice = 0n;
        s.peakPrice = 0n;
      }
    }
  }
  s.pending = null;
}

function decide(line: {
  asset: Asset;
  t: number;
  open: string;
  close: string;
}): string {
  const a = line.asset;
  const s = state.get(a)!;
  const open = BigInt(line.open);
  const close = BigInt(line.close);

  if (line.t !== prevT) {
    prevT = line.t;
    stepIndex += 1;
  }

  // 1. Settle any pending order for this asset at this candle's open.
  applyFill(a, open, line.t);

  // 2. Update trend state on the close.
  const logClose = Math.log(Number(close));
  s.seen += 1;
  if (s.seen === 1) {
    s.emaFast = logClose;
    s.emaSlow = logClose;
  } else {
    s.emaFast += alphaFast * (logClose - s.emaFast);
    s.emaSlow += alphaSlow * (logClose - s.emaSlow);
  }
  s.latestClose = close;
  if (s.posQty > 0n) {
    if (close > s.peakPrice) s.peakPrice = close;
  }

  // Never decide while an order for this asset is still waiting to fill.
  if (s.pending) return '{"action":"hold"}';

  const gap = s.emaFast - s.emaSlow; // log ratio fast/slow
  const holding = s.posQty > 0n;

  // 3. Exits first: trend break, trailing give-back, or hard stop.
  if (holding) {
    const trendBroken = gap < -0.01; // fast 1% below slow: trend has reversed
    const gaveBack =
      s.peakPrice > 0n &&
      Number(close) < Number(s.peakPrice) * (1 - TRAIL_GIVEBACK);
    const stopped =
      s.entryPrice > 0n &&
      Number(close) < Number(s.entryPrice) * (1 - HARD_STOP);
    if (trendBroken || gaveBack || stopped) {
      const e = totalHoldings();
      const qty = (e * P_BTC) / close; // pct 100: whole position or more
      s.pending = { kind: "sell", spend: 0n, qty, t: line.t };
      s.lastExitStep = stepIndex;
      return '{"action":"sell","pct":100}';
    }
    return '{"action":"hold"}';
  }

  // 4. Entries: uptrend confirmed, warmed up, cooled down, not too late.
  if (
    stepIndex >= WARMUP_STEPS &&
    stepIndex <= LAST_BUY_STEP &&
    stepIndex - s.lastExitStep >= EXIT_COOLDOWN_STEPS &&
    gap > Math.log(1 + ENTRY_GAP)
  ) {
    const e = totalHoldings();
    const cash = btc - pendingBuySpend();
    const spend40 = (e * BigInt(BUY_PCT)) / 100n;
    const spend20 = (e * BigInt(SMALL_BUY_PCT)) / 100n;
    if (cash >= spend40) {
      s.pending = { kind: "buy", spend: spend40, qty: 0n, t: line.t };
      return '{"action":"buy","pct":40}';
    }
    if (cash >= spend20) {
      s.pending = { kind: "buy", spend: spend20, qty: 0n, t: line.t };
      return '{"action":"buy","pct":20}';
    }
  }

  return '{"action":"hold"}';
}

// --- Line pump: answer each line before the next is read --------------------
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const raw = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (raw.length === 0) continue;
    let out = '{"action":"hold"}';
    try {
      const line = JSON.parse(raw);
      if (
        line &&
        typeof line.asset === "string" &&
        (line.asset === "ETH" || line.asset === "SOL" || line.asset === "RAY") &&
        typeof line.t === "number" &&
        typeof line.open === "string" &&
        typeof line.close === "string"
      ) {
        out = decide(line);
      }
    } catch {
      out = '{"action":"hold"}';
    }
    process.stdout.write(out + "\n");
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
