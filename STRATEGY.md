# Strategy: EMA Trend Following with Drawdown Guard and Fee Efficiency

This bot implements a deterministic trend-following strategy using Exponential Moving Averages (EMAs) computed purely with exact integer arithmetic via `BigInt` in Node 22.

## Key Mechanisms

1. **EMAs & Signals**:
   - Maintains short and long EMAs for each asset (ETH, SOL, RAY) updated on every candle close.
   - **Buy Signal**: Triggered when the short EMA is above the long EMA and the latest close exceeds the long EMA, and the asset is not currently held (`heldQty == 0`). Size: 50% of total holdings `E`.
   - **Sell Signal**: Triggered when the short EMA drops below the long EMA while holding the asset (`heldQty > 0`). Size: 100% of holdings.

2. **Holdings & Valuation (`E`)**:
   - Total holdings `E` equals the cash BTC balance plus the market value of all held asset positions valued at their latest close (`floor(qty * close / 10^12)`).

3. **Fee & Rejection Management**:
   - Accounts for the 0.3% trading fee (`9970 / 10000`) on both buys and sells.
   - Respects BTC balance constraints: buys are only issued when available BTC balance covers the required spend.
   - Fully deterministic: zero randomness, no Date/time dependencies, and strict adherence to input/output formatting.
