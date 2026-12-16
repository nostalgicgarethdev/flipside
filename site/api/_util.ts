export const UA = { "user-agent": "Mozilla/5.0 (Flipside; +https://flipside-perps.vercel.app)", accept: "application/json" };
export async function getJson(url: string, ms = 9000): Promise<any> {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { headers: UA, signal: c.signal }); if (!r.ok) throw new Error(url.split("?")[0] + " " + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
export function send(res: any, status: number, body: unknown, cache = "s-maxage=20, stale-while-revalidate=60") {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", cache);
  res.status(status).send(JSON.stringify(body));
}
export const isMint = (s: unknown): s is string => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
