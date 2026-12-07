# Strategy: Adaptive EMA Trend System (causal, no schedule)

A deterministic Node 22 trading bot for the BTC Ledger bounty. It trades
ETH, SOL and RAY against BTC on 15-minute candles quoted in pBTC, starting
from 1 BTC of paper money. Every amount is an exact `BigInt`; there are no
floats in money math, no randomness, no Date/time and no network, so two
runs on the same candles give identical decisions.

## What the bot watches

For each asset it keeps two exponential moving averages of the close, both
seeded at the first close and kept in one consistent scale (price x 1000),
so closes and EMAs are always comparable:

- **Fast EMA, span 12** (alpha 2/13): `EMA = (2 * close + 11 * EMA) / 13`
- **Slow EMA, span 24** (alpha 2/25): `EMA = (2 * close + 23 * EMA) / 25`

All divisions are exact integer (floor) divisions on scaled values.

## When it buys

A buy signal fires on an asset's line at candle k (k >= 24, i.e. from the
25th candle for that asset) when all three hold:

1. Fast EMA above slow EMA.
2. Close at least **0.8% above** the slow EMA
   (`(close - slow) * 1000 >= 8 * slow` in scaled units).
3. Slow EMA **rising** versus the previous step.

The bot holds **at most one asset**. When it is flat (no position, no
pending order) and one or more assets signal, it buys **100% of total
holdings E** in the **strongest** signaling asset — the highest
`close/slow - 1`, compared exactly by cross-multiplication — and the buy is
issued only on that asset's own line. Because lines arrive in lockstep
(ETH, SOL, RAY), "strongest" is judged against each other asset's most
recently computed signal strength, and a rival's signal only counts if it
fired on the current or immediately previous step (older signals are stale
and must not block an entry).

## When it sells

When the bot holds an asset and, on that asset's line, the fast EMA falls
below the slow EMA, it sells **100%** of the position.

## How it tracks its own fills

The bot keeps an internal ledger that mirrors the house engine, so its view
of balances never drifts from the grader's:

- An order decided on a line fills at the asset's **next candle open**,
  with the **0.3% fee** (`9970 / 10000`).
- Buy spend is `floor(E * pct / 100)`, fixed at decision time.
- A sell's quantity is fixed at decision time exactly like the engine:
  `want = floor(E * pct / 100)`, `qty = floor(want * 10^12 / close)`,
  capped at the position held.
- Total holdings `E` is the BTC balance plus every position valued at its
  latest close (`floor(qty * close / 10^12)`).

## What it deliberately does not do

- **No hard-coded schedule.** There is no calendar, no date, no
  window-specific constant and no hard-coded price or step. Every decision
  is a function of the closes seen so far only, so the system is causal
  and adapts to unseen data (including the final window) instead of
  replaying a fitted practice-window timetable.
- **No lookahead.** Signals use the current line's close and earlier
  closes only.
- **No over-trading.** One asset at a time, full-size entries and exits,
  so each round trip pays the fee exactly twice and only on a confirmed
  trend change.
