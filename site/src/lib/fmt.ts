export const usd = (v: number | null | undefined, d = 2) => v == null || !isFinite(v) ? "—" : "$" + compact(v, d);
export function compact(v: number, d = 2) {
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(d) + "B";
  if (a >= 1e6) return (v / 1e6).toFixed(d) + "M";
  if (a >= 1e4) return (v / 1e3).toFixed(1) + "K";
  return v.toLocaleString("en-US", { maximumFractionDigits: d });
}
export function price(v: number | null | undefined) {
  if (v == null || !isFinite(v)) return "—";
  if (v >= 1) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  if (v === 0) return "$0";
  const s = v.toPrecision(4); return "$" + (s.includes("e") ? v.toFixed(12).replace(/0+$/, "") : s);
}
export const pct = (v: number | null | undefined) => v == null || !isFinite(v) ? "—" : (v >= 0 ? "+" : "") + v.toFixed(Math.abs(v) >= 100 ? 0 : 1) + "%";
export const cls = (v: number | null | undefined) => v == null ? "muted" : v >= 0 ? "up" : "down";
export function age(ms: number | null | undefined) {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m old";
  if (s < 86400) return Math.round(s / 3600) + "h old";
  if (s < 86400 * 60) return Math.round(s / 86400) + "d old";
  return Math.round(s / (86400 * 30)) + "mo old";
}
export const short = (s: string, n = 4) => s.slice(0, n) + "…" + s.slice(-n);
export const isMint = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());
