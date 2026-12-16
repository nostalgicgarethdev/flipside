# Flipside protocol layer

Browser-safe client: `flipside-client.ts` (copy it, plus the `lean/` folder, into the site; it imports only `@solana/web3.js`, `@solana/spl-token` and `buffer`). `tenfold-client.ts` is a re-export shim.
All builders return `BuiltTx { label, tx, signers, extraRequiredSigners }`: an UNSIGNED transaction whose fee payer is the user. `signers` are fresh keypairs for new accounts (never user keys) that must co-sign; `extraRequiredSigners` are other wallets (e.g. the keeper) that must also sign. Nothing here sends a transaction.

## Design on mainnet (2026-12-15)
- Core `EUj4…fLnB` is live and immutable. Adapter BTJX, feed GAtao, OracleAmm D9P5, reward CH9W, PropAMM GVN3 and PropAMM W8FG are closed.
- Oracle: `oracleAuth` = our keeper wallet; it signs core `UpdateOracle` (`buildOracleUpdate`, `oracleUpdateTx`, `keeperStepPrice`). Core clamps to maxMoveBps (half on consecutive slots), one update per slot.
- Matcher: PropAMM via `TradeWithMatcher`, single taker signature. Default matcher `7kgJ3z25dW3kvWKb7eh97Z2YrGBcEzLxiBjNjZoqN5Ai` (Crema's live copy, upgradeable by a third party). Override per market with `MarketEntry.matcherProgram`.
- Portfolio seed: `flipside-v1` (createAccountWithSeed accepts any seed ≤ 32 bytes).

## MarketEntry registry (one per coin, stored off-chain by the site)
```ts
interface MarketEntry {
  mint: string;              // pump.fun coin mint
  symbol?: string;
  status: "soon" | "live" | "paused";
  market?: string;           // core Market account        (required when live)
  lpPortfolio?: string;      // LP portfolio bound to ctx   (required when live)
  matcherCtx?: string;       // PropAMM ctx                 (required when live)
  matcherProgram?: string;   // default 7kgJ3z25…qN5Ai
  oracleKeeper?: string;     // keeper wallet = oracleAuth (info)
  pool?: string;             // optional PumpSwap pool
}
```
`isMarketLive(entry)` → false means show "market opening soon" and disable trade buttons.

## What the site calls (owner = connected wallet public key)
| action | call |
|---|---|
| create portfolio | `ensurePortfolio(conn, owner)` (no-op tx if it already exists) |
| deposit USDC | `depositCollateral(conn, owner, amountE6)` (creates the portfolio if missing) |
| withdraw USDC | `withdrawCollateral(conn, owner, amountE6)` |
| open long/short | `openFromUi(conn, owner, entry, { side, marginUsdcE6, leverageX100, slippageBps?, depositUsdcE6? })` — enforces $5 minimum margin and 1x–10x; or low-level `open(conn, owner, { market, lpPortfolio, matcherCtx, side, qty, limitPrice, depositUsdcE6? })` |
| close | `closeFromUi(conn, owner, entry, { fractionBps?, slippageBps? })` or `close(conn, owner, { market, lpPortfolio, matcherCtx, side, qty, limitPrice })` (side = side held) |
| realize flat-leg PnL | `realize(conn, owner)` |
| read positions | `readPositions(conn, owner)` → capital, equity, positions[{side, qty, entryPrice, markPrice, unrealizedPnl, liquidationPrice, leverageX100}] |
| read market | `readMarket(conn, market)`, `listMarkets(conn)` |
| insurance (pooled LP) deposit | `depositInsuranceBundle(conn, lp, market, amountE6)` → { tx, receipt, receiptKeypair } |
| insurance withdraw | `withdrawInsuranceBundle(conn, lp, market, receipt, burnShares)`; shares via `readInsuranceShares(conn, market, owner)` |
| insurance withdraw blocked after liquidation | `clearDeadLegTx(conn, payer, market, lpPortfolio)` (permissionless) then retry |
| LP (market maker, our seed) | `initLpBundle(conn, lpOwner, market, { seedDepositUsdcE6 })`, `depositLpCollateral`, `withdrawLpCollateral`, `updateLpQuote` |
| market create (us) | `createMarketBundle(conn, creator, keeperPubkey, coinMint, initPriceE6)` |
| keeper | `oracleUpdateTx(conn, keeper, market, price)`, `keeperStepPrice`, `fetchPumpPriceUsd`, `twap`, `checkKeeperPrice` |
| liquidation bot | `liquidatePosition(conn, liquidator, market, victimPortfolio)` |

Amounts are USDC E6 bigints (`E6 = 1_000_000n`). `qtyFor(marginE6, leverageX100, priceE6)` sizes a position.
Important: at exactly 10x, the 30 bps LP spread and 10 bps fee are charged on top of the 10% initial margin, so opening with free capital == margin fails with insufficientMargin (107). `openFromUi` deposits margin × 1.05 by default.
