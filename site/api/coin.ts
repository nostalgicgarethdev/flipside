import { getJson, send, isMint } from "./_util.js";
import { MARKETS as registry } from "./_markets.js";
export default async function handler(req: any, res: any) {
  const mint = req.query?.mint;
  if (!isMint(mint)) return send(res, 400, { error: "bad mint" }, "no-store");
  const [ds, pf] = await Promise.allSettled([
    getJson("https://api.dexscreener.com/tokens/v1/solana/" + mint),
    getJson("https://frontend-api-v3.pump.fun/coins/" + mint),
  ]);
  const pairs: any[] = ds.status === "fulfilled" && Array.isArray(ds.value) ? ds.value : [];
  const pumpswap = pairs.filter((p) => p.dexId === "pumpswap").sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  const best = pumpswap ?? pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  const p = pf.status === "fulfilled" ? pf.value : null;
  if (!best && !p) return send(res, 404, { error: "Not a coin we can find on pump.fun or its pools." }, "s-maxage=30");
  const reg = (registry as any[]).find((m) => m.mint === mint && m.status === "live") ?? null;
  send(res, 200, {
    mint, name: String(p?.name ?? best?.baseToken?.name ?? "Unknown").trim(), symbol: String(p?.symbol ?? best?.baseToken?.symbol ?? "").trim(),
    image: p?.image_uri ?? best?.info?.imageUrl ?? null, description: p?.description ?? null,
    isPump: /pump$/.test(mint) || !!p, stage: p ? (p.complete ? "graduated" : "curve") : (best ? "graduated" : "curve"),
    creator: p?.creator ?? null, createdAt: p?.created_timestamp ?? best?.pairCreatedAt ?? null,
    priceUsd: best ? Number(best.priceUsd) : (p?.usd_market_cap && p?.total_supply ? p.usd_market_cap / (p.total_supply / 1e6) : null),
    mcapUsd: best?.marketCap ?? best?.fdv ?? p?.usd_market_cap ?? null,
    liquidityUsd: best?.liquidity?.usd ?? null, vol24: best?.volume?.h24 ?? null,
    change1h: best?.priceChange?.h1 ?? null, change24h: best?.priceChange?.h24 ?? null,
    pool: best?.pairAddress ?? null, poolDex: best?.dexId ?? null, twitter: p?.twitter ?? null, website: p?.website ?? null,
    market: reg,
  });
}
