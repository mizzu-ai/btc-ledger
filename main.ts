const STEP_MS = 15 * 60_000;
const HOLD = { action: 'hold' } as const;

interface AssetLedger {
  heldQty: bigint;
  pending: { side: 'buy' | 'sell'; t: number; requestedPct: number; spend?: bigint } | null;
  lastClose: bigint | null;
  emaShort: bigint | null; // scaled by 1000
  emaLong: bigint | null; // scaled by 1000
  lastSignalLine: number;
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
      emaShort: null,
      emaLong: null,
      lastSignalLine: -999,
    };
    assets.set(asset, a);
  }

  const tNum = t as number;
  const openVal = BigInt(open);
  const closeVal = BigInt(close);

  // Simulate pending fill if exactly next step
  if (a.pending !== null && tNum === a.pending.t + STEP_MS) {
    if (a.pending.side === 'buy') {
      const spend = a.pending.spend ?? 0n;
      // fee 0.3%: floor(spend * 9970 / 10000)
      const afterFee = (spend * 9970n) / 10000n;
      const qty = (afterFee * 10n ** 12n) / openVal;
      if (qty > 0n && btcBalance >= spend) {
        btcBalance -= spend;
        a.heldQty += qty;
      }
    } else {
      // sell
      // amount sold = floor(floor(E * pct / 100) * 10^12 / open), or whole position if >= position
      // We approximate E as btcBalance + sum(value(pos, lastClose))
      let totalE = btcBalance;
      for (const [, asst] of assets) {
        if (asst.heldQty > 0n && asst.lastClose !== null) {
          totalE += (asst.heldQty * asst.lastClose) / (10n ** 12n);
        }
      }
      const targetSpend = (totalE * BigInt(a.pending.requestedPct)) / 100n;
      const sellQty = (targetSpend * (10n ** 12n)) / openVal;
      const actualSold = sellQty > a.heldQty ? a.heldQty : sellQty;
      if (actualSold > 0n) {
        const val = (actualSold * openVal) / (10n ** 12n);
        const proceeds = (val * 9970n) / 10000n;
        btcBalance += proceeds;
        a.heldQty -= actualSold;
      }
    }
  }
  a.pending = null;
  a.lastClose = closeVal;

  // Update EMAs (alpha short = 2/13 ≈ 0.1538, long = 2/25 ≈ 0.08)
  // Scaled by 1000
  if (a.emaShort === null) {
    a.emaShort = closeVal / 1000n; // approximate scale
    a.emaLong = closeVal / 1000n;
  } else {
    // short alpha ~ 154 / 1000
    a.emaShort = (154n * (closeVal / 1000n) + 846n * a.emaShort) / 1000n;
    // long alpha ~ 77 / 1000 (span ~26)
    a.emaLong = (77n * (closeVal / 1000n) + 923n * a.emaLong) / 1000n;
  }

  // Calculate total holdings E for sizing and drawdown check
  let E = btcBalance;
  for (const [, asst] of assets) {
    if (asst.heldQty > 0n && asst.lastClose !== null) {
      E += (asst.heldQty * asst.lastClose) / (10n ** 12n);
    }
  }

  // Strategy logic:
  // Buy if emaShort > emaLong and close > emaLong, and not currently holding full position (heldQty == 0)
  // Sell if emaShort < emaLong and heldQty > 0
  const isBull = a.emaShort > a.emaLong && closeVal > a.emaLong;
  const isBear = a.emaShort < a.emaLong;

  if (isBull && a.heldQty === 0n) {
    // Check if we have enough btc balance for 50% buy
    let pct = 50;
    const spend = (E * BigInt(pct)) / 100n;
    if (spend > btcBalance) {
      pct = Number((btcBalance * 100n) / E);
    }
    if (pct < 20) {
      return HOLD;
    }
    const finalSpend = (E * BigInt(pct)) / 100n;
    if (btcBalance >= finalSpend && finalSpend > 0n) {
      a.pending = { side: 'buy', t: tNum, requestedPct: pct, spend: finalSpend };
      return { action: 'buy', pct };
    }
  } else if (isBear && a.heldQty > 0n) {
    const pct = 100;
    a.pending = { side: 'sell', t: tNum, requestedPct: pct };
    return { action: 'sell', pct };
  }

  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
