import { getJson, send } from "./_util.js";
import { MARKETS as registry } from "./_markets.js";

type Coin = {
  mint: string; name: string; symbol: string; image: string | null; stage: "graduated" | "curve";
  priceUsd: number | null; mcapUsd: number | null; vol24: number | null; change1h: number | null; change24h: number | null;
  liquidityUsd: number | null; pool: string | null; createdAt: number | null; market: string | null; spark?: number[];
};
const MIN_POOL_USD = 25000;
const ERRS: string[] = [];

const PINNED = ["9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump","CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump","2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump","Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump","ED5nyyWEzpPPiWimP8vYm7sD7TPH83EKPkuVu3mxpump"];
async function trending(): Promise<Coin[]> {
  const pages = await Promise.allSettled([1, 2, 3].map((p) => getJson("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=base_token,dex&page=" + p)));
  const out: Coin[] = [];
  for (const pg of pages) {
    if (pg.status !== "fulfilled") { ERRS.push(String((pg as any).reason?.message ?? pg)); continue; }
    const inc = new Map<string, any>((pg.value.included ?? []).map((t: any) => [t.id, t.attributes]));
    for (const d of pg.value.data ?? []) {
      const a = d.attributes; const bid = d.relationships?.base_token?.data?.id ?? ""; const bt = inc.get(bid) ?? {};
      const mint: string = bt.address ?? String(bid).replace("solana_", "");
      if (!mint || !/pump$/.test(mint)) continue; // pump.fun-born coins only
      out.push({
        mint, name: bt.name ?? String(a.name).split(" / ")[0], symbol: bt.symbol ?? String(a.name).split(" / ")[0], image: bt.image_url && bt.image_url !== "missing.png" ? bt.image_url : null,
        stage: "graduated", priceUsd: num(a.base_token_price_usd), mcapUsd: num(a.market_cap_usd) ?? num(a.fdv_usd), vol24: num(a.volume_usd?.h24),
        change1h: num(a.price_change_percentage?.h1), change24h: num(a.price_change_percentage?.h24), liquidityUsd: num(a.reserve_in_usd),
        pool: a.address, createdAt: a.pool_created_at ? Date.parse(a.pool_created_at) : null, market: null,
      });
    }
  }
  return out;
}
async function pinned(): Promise<Coin[]> {
  try {
    const rows: any[] = await getJson("https://api.dexscreener.com/tokens/v1/solana/" + PINNED.join(","));
    const best = new Map<string, any>();
    for (const r of rows) { const m = r.baseToken?.address; if (!m) continue; const b = best.get(m); if (!b || (r.liquidity?.usd ?? 0) > (b.liquidity?.usd ?? 0)) best.set(m, r); }
    return [...best.values()].map((r) => ({ mint: r.baseToken.address, name: r.baseToken.name.trim(), symbol: r.baseToken.symbol.trim(), image: r.info?.imageUrl ?? null, stage: "graduated" as const,
      priceUsd: num(r.priceUsd), mcapUsd: num(r.marketCap ?? r.fdv), vol24: num(r.volume?.h24), change1h: num(r.priceChange?.h1), change24h: num(r.priceChange?.h24), liquidityUsd: num(r.liquidity?.usd),
      pool: r.pairAddress, createdAt: num(r.pairCreatedAt), market: null }));
  } catch (e: any) { ERRS.push(String(e?.message ?? e)); return []; }
}
async function pumpCurve(): Promise<Coin[]> {
  try {
    const rows = await getJson("https://frontend-api-v3.pump.fun/coins/currently-live?limit=40&offset=0&includeNsfw=false");
    return (rows ?? []).filter((r: any) => !r.complete && !r.nsfw).map((r: any) => ({
      mint: r.mint, name: r.name, symbol: r.symbol, image: r.image_uri ?? null, stage: "curve" as const,
      priceUsd: r.usd_market_cap && r.total_supply ? r.usd_market_cap / (r.total_supply / 1e6) : null, mcapUsd: num(r.usd_market_cap),
      vol24: null, change1h: null, change24h: null, liquidityUsd: null, pool: null, createdAt: num(r.created_timestamp), market: null,
    }));
  } catch { return []; }
}
const num = (v: any) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));

export default async function handler(_req: any, res: any) {
  const [tr, pin, curve] = await Promise.all([trending().catch(() => []), pinned(), pumpCurve()]);
  const grad = [...pin, ...tr];
  const seen = new Set<string>(); const coins: Coin[] = [];
  for (const c of [...grad, ...curve]) { if (seen.has(c.mint)) continue; seen.add(c.mint); coins.push(c); }
  const reg = new Map((registry as any[]).map((m) => [m.mint, m]));
  for (const c of coins) c.market = ((reg.get(c.mint) as any)?.status === "live" ? (reg.get(c.mint) as any).market : null) ?? null;
  send(res, 200, { at: Date.now(), minPoolUsd: MIN_POOL_USD, errors: ERRS.splice(0), coins });
}
