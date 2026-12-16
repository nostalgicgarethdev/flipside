# Flipside

Flipside is a perpetual futures exchange for pump.fun coins on Solana. Traders can go long or short a coin's price, with leverage, without buying the coin itself. Positions are margined and settled in USDC.

Live site: https://www.useflipside.click

## How it works

- **Percolator core.** Positions, margin, LP pools and insurance live in Percolator, a perps program on Solana written by Anatoly Yakovenko. The core used here is the immutable mainnet "Lean" deployment. Trades go through the core and its PropAMM matcher.
- **Price from the coin's own pool.** Each market's price is read on-chain from the coin's pump.fun bonding curve or, once graduated, its PumpSwap pool, converted to USD with the SOL/USD price. The keeper targets a five-minute time-weighted average of those reads, so a single-block spike barely moves it.
- **Keeper.** A keeper wallet is the market's oracle authority. It posts the target price to the core on a fixed interval. Each update is limited in how far it can move the on-chain price, and the core enforces its own per-update band as well. If price reads fail, the keeper pushes nothing and eventually halts. If the keeper stops, the market fails safe: opening new risk is blocked while closing stays open.
- **Client library.** `lab/flipside-client.ts` (copied into `site/src/protocol/`) builds unsigned transactions for the trader's own wallet: create a portfolio, deposit or withdraw USDC, open and close longs and shorts, read positions, and LP and insurance operations. The wallet signs in the browser; nothing in the client holds user keys.
- **Serverless API.** The site's `/api` functions relay a small allowlist of Solana RPC calls, so the RPC provider key stays server-side, and serve the market registry, coin data and price history.

The client API is described in [lab/CLIENT.md](lab/CLIENT.md).

## Status and risks

Flipside is a capped soft launch. Each live market runs at up to 3x leverage with small per-trade and per-side open-interest caps, and caps only rise as the LP pool grows.

Percolator is formally verified by its authors but has not had an independent security audit, and earlier Percolator test markets were drained by bugs before the current version. Memecoins are volatile and leverage can liquidate a position quickly. Use at your own risk.

Flipside is independent and is not affiliated with pump.fun, Solana Labs or Anatoly Yakovenko.

## Project layout

```
site/                     Vite + React front end and Vercel serverless API
  api/                    /api functions: rpc relay, markets registry, coin, discover, ohlcv
  src/                    UI (pages, wallet picker, chart)
  src/protocol/           Browser copy of the Flipside client and Percolator Lean helpers
  public/brand/           Logo, favicon and social image
lab/                      Off-chain tooling (Node + tsx)
  flipside-client.ts      Flipside client library (unsigned transaction builders and readers)
  CLIENT.md               Client API reference
  lean/                   Percolator Lean instruction builders, parsers and discovery helpers
  launch/common.mts       Shared helpers: RPC from env, keypair loading, simulate-or-send
  launch/price.mts        On-chain price reader for pump.fun coins
  launch/launch.mts       Create, seed and list a market (dry run by default)
  launch/keeper.mts       Oracle keeper that posts the pool price to a market
  launch/topup-depth.mts  Add LP and insurance depth to an existing market
  launch/close-market.mts Close a market and reclaim LP and insurance funds (dry run by default)
  launch/fund-check.mts   Read-only funding and balance check
  test/                   Unit tests for client helpers and the price reader
```

## Running locally

Requirements: Node.js 20 or newer.

### Site

```
cd site
npm install
npm run dev        # http://localhost:43571
npm run build      # production build into site/dist
```

The `/api` functions run on Vercel. For local API testing use `vercel dev` from `site/`, with the environment variables below set.

### Environment

Copy `.env.example` to `.env` and fill in your own values. The RPC endpoint is read from `HELIUS_RPC_URL` (or `MAINNET_RPC` as a fallback). On Vercel, set it as a server-side environment variable; it is never bundled into the client.

### Lab scripts

```
cd lab
npm install
npm test
```

Wallet keypairs are not included. Scripts that sign expect keypair JSON files under `lab/secrets/` (git-ignored) and only ever log public keys.

```
# price of a coin, read-only
node --import tsx launch/price-live.mts

# plan a new market (dry run: simulates, sends nothing)
node --import tsx launch/launch.mts <coin-mint> --lp-usdc 50 --ins-usdc 10 --trade-cap 17 --oi-cap 70

# run the keeper for one update, or as a loop
node --import tsx launch/keeper.mts --market <market-address> --mint <coin-mint> --once

# funding check, read-only
node --import tsx launch/fund-check.mts
```

Sending transactions on mainnet requires `--execute`, and `launch.mts --execute` on mainnet also requires `LAUNCH_CONFIRM=I_APPROVE_MAINNET_SPEND`. Only run these with wallets and funds you control.

## License

No license is granted; all rights reserved by the authors.
