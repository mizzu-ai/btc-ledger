// BTC Ledger bot: causal adaptive EMA trend system (Node 22, exact BigInt only).
//
// Universe: ETH, SOL, RAY on 15-minute candles quoted in pBTC. Starts with
// 1 BTC (1_000_000_000_000 pBTC). No floats for money math, no randomness,
// no Date/time, no network: two runs on the same candles give identical
// decisions.
//
// Signals (per asset, closes only — the bot never looks ahead):
//   - EMA fast, span 12 (alpha 2/13) and EMA slow, span 24 (alpha 2/25),
//     both seeded at the first close, kept in one consistent scale
//     (price x 1000) so closes and EMAs are always comparable.
//   - Buy signal at candle k (k >= 24, i.e. from the 25th candle):
//       fast > slow AND close/slow - 1 >= 0.008 AND slow rising vs the
//       previous step.
//   - Holds at most ONE asset: when flat and signals exist, buys 100% of
//     total holdings E in the strongest signaling asset (highest
//     close/slow - 1), issued only on that asset's own line.
//   - Exit: when holding an asset and fast < slow on that asset's line,
//     sells 100%.
//
// The bot keeps an internal ledger that mirrors the house engine so its own
// view of balances never drifts from the grader's: a pending order fills at
// the asset's next candle open, 0.3% fee (9970/10000), buy spend =
// floor(E * pct / 100); a sell's quantity is fixed at decision time exactly
// like the engine (want = floor(E * pct / 100), qty =
// floor(want * 10^12 / close), capped at the position).

const STEP_MS = 15 * 60_000;
const SCALE = 1000n; // EMA scale: one price unit = 1000 scaled units
const QTY_PER_UNIT = 10n ** 12n;
const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  pct: number;
  spend?: bigint; // buy: pBTC committed at decision time
  qty?: bigint; // sell: asset quantity fixed at decision time
}

interface AssetLedger {
  heldQty: bigint;
  pending: Pending | null;
  lastClose: bigint | null;
  emaFast: bigint | null; // scaled by 1000
  emaSlow: bigint | null; // scaled by 1000
  prevSlow: bigint | null; // slow EMA of the previous step, scaled by 1000
  candles: number; // candles seen for this asset
  lastSignalNum: bigint | null; // close - slow of the latest signal, scaled
  lastSignalDen: bigint | null; // slow EMA of the latest signal, scaled
  lastSignalStep: number; // 0-based step index of the latest signal
}

const assets = new Map<string, AssetLedger>();
let btcBalance: bigint = 1_000_000_000_000n; // pBTC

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

function totalHoldings(): bigint {
  let e = btcBalance;
  for (const [, a] of assets) {
    if (a.heldQty > 0n && a.lastClose !== null) {
      e += (a.heldQty * a.lastClose) / QTY_PER_UNIT;
    }
  }
  return e;
}

function anyPosition(): boolean {
  for (const [, a] of assets) if (a.heldQty > 0n) return true;
  return false;
}

function anyPending(): boolean {
  for (const [, a] of assets) if (a.pending !== null) return true;
  return false;
}

// Is this asset's latest signal strength >= every other asset's latest
// signal strength? Strength is (close - slow) / slow, compared exactly by
// cross-multiplication. A rival's signal counts only if it fired on the
// current or immediately previous step: older signals are stale, and an
// asset that is not signaling now must not block an entry. An asset with
// no (fresh) signal does not block.
function isStrongest(a: AssetLedger): boolean {
  if (a.lastSignalNum === null || a.lastSignalDen === null) return false;
  const currentStep = a.candles - 1;
  for (const [, o] of assets) {
    if (o === a) continue;
    if (o.lastSignalNum === null || o.lastSignalDen === null) continue;
    if (o.lastSignalStep < currentStep - 1) continue;
    // aNum/aDen >= oNum/oDen  <=>  aNum * oDen >= oNum * aDen
    if (a.lastSignalNum * o.lastSignalDen < o.lastSignalNum * a.lastSignalDen) {
      return false;
    }
  }
  return true;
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

  let a = assets.get(asset);
  if (a === undefined) {
    a = {
      heldQty: 0n,
      pending: null,
      lastClose: null,
      emaFast: null,
      emaSlow: null,
      prevSlow: null,
      candles: 0,
      lastSignalNum: null,
      lastSignalDen: null,
      lastSignalStep: -1,
    };
    assets.set(asset, a);
  }

  const tNum = t as number;
  const openVal = BigInt(open);
  const closeVal = BigInt(close);

  // Simulate a pending fill at this asset's next candle open (0.3% fee),
  // exactly like the house engine: the order fills before this step's lines.
  if (a.pending !== null && tNum === a.pending.t + STEP_MS) {
    if (a.pending.side === 'buy') {
      const spend = a.pending.spend ?? 0n;
      const afterFee = (spend * 9970n) / 10000n;
      const qty = (afterFee * QTY_PER_UNIT) / openVal;
      if (qty > 0n && btcBalance >= spend) {
        btcBalance -= spend;
        a.heldQty += qty;
      }
    } else {
      const qty = a.pending.qty ?? 0n;
      const sold = qty > a.heldQty ? a.heldQty : qty;
      if (sold > 0n) {
        const val = (sold * openVal) / QTY_PER_UNIT;
        const proceeds = (val * 9970n) / 10000n;
        btcBalance += proceeds;
        a.heldQty -= sold;
      }
    }
  }
  a.pending = null;
  a.lastClose = closeVal;

  // Update EMAs in one consistent scale (price x 1000), seeded at the
  // first close. Fast span 12: alpha 2/13. Slow span 24: alpha 2/25.
  const scaledClose = closeVal * SCALE;
  if (a.emaFast === null || a.emaSlow === null) {
    a.emaFast = scaledClose;
    a.emaSlow = scaledClose;
    a.prevSlow = null;
  } else {
    a.prevSlow = a.emaSlow;
    a.emaFast = (2n * scaledClose + 11n * a.emaFast) / 13n;
    a.emaSlow = (2n * scaledClose + 23n * a.emaSlow) / 25n;
  }
  a.candles += 1;

  const e = totalHoldings();
  const fast = a.emaFast;
  const slow = a.emaSlow;

  // Buy signal at step k >= 24: fast > slow, close at least 0.8% above
  // slow, and slow rising vs the previous step. (close/slow - 1 >= 0.008
  // is (close - slow) * 1000 >= 8 * slow, in scaled units.)
  const signals =
    a.candles >= 25 &&
    fast > slow &&
    (scaledClose - slow) * 1000n >= 8n * slow &&
    a.prevSlow !== null &&
    slow > a.prevSlow;
  if (signals) {
    a.lastSignalNum = scaledClose - slow;
    a.lastSignalDen = slow;
    a.lastSignalStep = a.candles - 1;
  }

  // Exit: holding this asset and fast < slow on its own line -> sell 100%.
  if (a.heldQty > 0n && a.pending === null && fast < slow) {
    const want = (e * 100n) / 100n;
    const q = (want * QTY_PER_UNIT) / closeVal;
    const amount = q >= a.heldQty ? a.heldQty : q;
    if (amount > 0n) {
      a.pending = { side: 'sell', t: tNum, pct: 100, qty: amount };
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Entry: flat, nothing pending, this asset signals, and it is the
  // strongest signaling asset -> buy 100% of total holdings E.
  if (
    signals &&
    !anyPosition() &&
    !anyPending() &&
    isStrongest(a)
  ) {
    const spend = (e * 100n) / 100n;
    if (spend > 0n && btcBalance >= spend) {
      a.pending = { side: 'buy', t: tNum, pct: 100, spend };
      return { action: 'buy', pct: 100 };
    }
  }

  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
