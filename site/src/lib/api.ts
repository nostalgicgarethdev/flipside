export type Coin = { mint: string; name: string; symbol: string; image: string | null; stage: "graduated" | "curve"; priceUsd: number | null; mcapUsd: number | null; vol24: number | null; change1h: number | null; change24h: number | null; liquidityUsd: number | null; pool: string | null; createdAt: number | null; market: string | null };
export type CoinDetail = Coin & { description: string | null; isPump: boolean; creator: string | null; poolDex: string | null; twitter: string | null; website: string | null; market: any };
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
const cache = new Map<string, { t: number; v: any }>();
export async function j<T>(url: string, ttl = 15000): Promise<T> {
  const c = cache.get(url); if (c && Date.now() - c.t < ttl) return c.v;
  const r = await fetch(url); const v = await r.json();
  if (!r.ok) throw new Error(v?.error ?? "Request failed (" + r.status + ")");
  cache.set(url, { t: Date.now(), v }); return v;
}
export const getDiscover = () => j<{ at: number; minPoolUsd: number; coins: Coin[] }>("/api/discover");
export const getCoin = (mint: string) => j<CoinDetail>("/api/coin?mint=" + mint);
export const getCandles = (pool: string, tf: string) => j<{ candles: Candle[] }>("/api/ohlcv?pool=" + pool + "&tf=" + tf, 25000);
export const MIN_POOL_USD = 25000;
