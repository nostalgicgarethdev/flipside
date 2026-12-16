import { getJson, send, isMint } from "./_util.js";
const TF: Record<string, [string, number]> = { "1m": ["minute", 1], "5m": ["minute", 5], "15m": ["minute", 15], "1h": ["hour", 1], "4h": ["hour", 4], "1d": ["day", 1] };
export default async function handler(req: any, res: any) {
  const pool = req.query?.pool; const tf = TF[String(req.query?.tf ?? "5m")] ?? TF["5m"];
  if (!isMint(pool)) return send(res, 400, { error: "bad pool" }, "no-store");
  try {
    const j = await getJson("https://api.geckoterminal.com/api/v2/networks/solana/pools/" + pool + "/ohlcv/" + tf[0] + "?aggregate=" + tf[1] + "&limit=300&currency=usd");
    const list = (j?.data?.attributes?.ohlcv_list ?? []).map((r: number[]) => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] })).sort((a: any, b: any) => a.time - b.time);
    send(res, 200, { candles: list }, "s-maxage=30, stale-while-revalidate=120");
  } catch (e: any) { send(res, 502, { error: String(e?.message ?? e) }, "s-maxage=10"); }
}
