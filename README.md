<p align="center">
  <img src="docs/banner.png" alt="Flipside" width="100%">
</p>

<p align="center">
  <b>Long or short pump.fun coins on Solana, settled on-chain in USDC.</b>
</p>

<p align="center">
  <a href="https://www.useflipside.click"><img src="https://img.shields.io/badge/Live%20site-useflipside.click-7B5CF6?style=flat-square" alt="Live site"></a>
  <a href="https://solana.com"><img src="https://img.shields.io/badge/Built%20on-Solana-14101F?style=flat-square" alt="Solana"></a>
  <a href="#how-it-works"><img src="https://img.shields.io/badge/Runs%20on-Percolator-14101F?style=flat-square" alt="Percolator"></a>
  <a href="#status-and-risks"><img src="https://img.shields.io/badge/Stage-Soft%20launch-14101F?style=flat-square" alt="Soft launch"></a>
</p>

---

Flipside is a perpetual futures exchange for pump.fun coins. You pick a coin, pick a side and pick your leverage, and your wallet signs the trade. You never buy or hold the coin itself: positions are margined and settled in USDC, and liquidity providers and an insurance pool back the other side.

This repository holds the Flipside web app, its serverless API, the client library that builds the transactions, and the scripts that launch markets and keep their prices updated.

## Main CA

`9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump`

[pump.fun](https://pump.fun/coin/9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump) | [Solscan](https://solscan.io/token/9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump)

## Screenshots

<p align="center">
  <img src="docs/screenshot-trade.png" alt="FLIPSIDE-PERP trade page" width="100%">
</p>

<p align="center"><i>The FLIPSIDE-PERP trade page: spot chart, long and short ticket, leverage and risk panel.</i></p>

<p align="center">
  <img src="docs/screenshot-discover.png" alt="Flipside Discover page" width="100%">
</p>

<p align="center"><i>Discover: the live perps markets at the top, and pump.fun coins you can open below.</i></p>

<p align="center">
  <img src="docs/market-two-is-open.png" alt="Market two is open" width="100%">
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/two-markets-live.png" alt="Two markets live"></td>
    <td width="50%"><img src="docs/nobody-gave-you-a-way-to-short-one.png" alt="Nobody gave you a way to short one"></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/one-way-vs-two-way.png" alt="One-way bet vs two-way"></td>
    <td width="50%"><img src="docs/shipped-this-week.png" alt="Shipped this week"></td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
  subgraph Trading
    T["Trader wallet"] -->|signs trades| S["Flipside site"]
  end
  subgraph Price
    P["Coin's PumpSwap pool"] -->|read on-chain| K["Keeper"]
  end
  S -->|open / close long or short| C["Percolator core program"]
  K -->|posts oracle price| C
  L["LPs and insurance"] -->|back the other side| C
```

- **Percolator core.** Positions, margin, LP pools and insurance live in Percolator, a perps program on Solana written by Anatoly Yakovenko. Flipside uses the immutable mainnet "Lean" deployment. Trades go through the core and its PropAMM matcher.
- **Price from the coin's own pool.** Each market's price is read on-chain from the coin's pump.fun bonding curve or, once graduated, its PumpSwap pool, and converted to USD with the SOL/USD price. The keeper targets a five-minute time-weighted average of those reads, so a single-block spike barely moves it.
- **Keeper.** A keeper wallet is the market's oracle authority and posts the target price to the core on a fixed interval. Each update is limited in how far it can move the on-chain price, and the core enforces its own per-update band as well. If price reads fail, the keeper pushes nothing and eventually halts. If the keeper stops, the market fails safe: opening new risk is blocked while closing stays open.
- **LPs and insurance.** Each market has a USDC liquidity pool and an insurance pool. They take the other side of trader positions and earn fees.
- **Client library.** `lab/flipside-client.ts` (copied into `site/src/protocol/`) builds unsigned transactions for the trader's own wallet: create a portfolio, deposit or withdraw USDC, open and close longs and shorts, read positions, and LP and insurance operations. The wallet signs in the browser; nothing in the client holds user keys.
- **Serverless API.** The site's `/api` functions relay a small allowlist of Solana RPC calls, so the RPC provider key stays server-side, and serve the market registry, coin data and price history.

## Live markets

| Market | Coin | Max leverage | Trade cap | Open interest cap per side |
| --- | --- | --- | --- | --- |
| FLIPSIDE-PERP | Flipside | 3x | about $17 | about $70 |
| DMR-PERP | DeadManRolln | 3x | about $14 | about $57 |
| CATE-PERP | Catecoin | 3x | about $14 | about $57 |

All three markets are part of the soft launch. Caps are there on purpose while the pools are small, and they rise only as the LP pools grow. Other coins on the site show "opening soon" until they have a market.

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
docs/                     Images used in this README
```

## Running locally

Requirements: Node.js 20 or newer.

### Site

```bash
cd site
npm install
npm run dev        # http://localhost:43571
npm run build      # production build into site/dist
```

The `/api` functions run on Vercel. For local API testing use `vercel dev` from `site/`, with the environment variables below set.

### Environment variables

Copy `.env.example` to `.env` and fill in your own values. Never commit `.env`.

| Variable | Used by | Purpose |
| --- | --- | --- |
| `HELIUS_RPC_URL` | `site/api/rpc.ts`, lab scripts | Solana mainnet RPC endpoint. Server-side only on Vercel; never bundled into the client. |
| `MAINNET_RPC` | same | Optional fallback RPC endpoint. |
| `LAUNCH_CONFIRM` | `lab/launch/launch.mts` | Must be `I_APPROVE_MAINNET_SPEND` for `--execute` on mainnet. |
| `VERCEL_TOKEN` | `lab/launch/launch.mts` | Only for `--execute --deploy`. |

### Lab scripts

```bash
cd lab
npm install
npm test
```

Wallet keypairs are not included. Scripts that sign expect keypair JSON files under `lab/secrets/` (git-ignored) and only ever log public keys.

```bash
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

## Status and risks

- Flipside is a capped soft launch. Live markets run at up to 3x leverage with small per-trade and per-side open-interest caps.
- Percolator is formally verified by its authors but has not had an independent security audit, and earlier Percolator test markets were drained by bugs before the current version.
- Memecoins are volatile, and leverage can liquidate a position quickly. You can lose your margin.
- USDC can be frozen by its issuer.
- Nothing here is financial advice. Use at your own risk.

Flipside is independent and is not affiliated with pump.fun, Solana Labs or Anatoly Yakovenko.

## Links

- Live site: https://www.useflipside.click
- How it works on the site: https://www.useflipside.click/how
- Client API reference: [lab/CLIENT.md](lab/CLIENT.md)

<p align="center">
  <img src="docs/logo.png" alt="Flipside logo" width="72">
</p>

## License

No license is granted; all rights reserved by the authors.
