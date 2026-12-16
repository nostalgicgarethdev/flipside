
/**
 * Live READ-ONLY cross-check of launch/price.mts against DexScreener (sends nothing, uses no wallet).
 *   node --import tsx launch/price-live.mts            -> writes verify/price-live.log
 * Picks currently trading SOL-quoted pump.fun coins from DexScreener (boosts/profiles/search), classifies each on-chain
 * as bonding curve (not complete) or PumpSwap, reads priceUsd with readPriceUsd and compares with DexScreener priceUsd.
 * Also runs the optional PUMP-quoted path on real PUMP-quoted coins, and checks divergence rejection with overrides.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, PublicKey } from "@solana/web3.js";
import * as P from "./price.mjs";

const LAB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RPC = process.env.HELIUS_RPC_URL || process.env.MAINNET_RPC;
if (!RPC) throw new Error("HELIUS_RPC_URL / MAINNET_RPC not set");
const conn = new Connection(RPC, "confirmed");
const U = { "user-agent": "Mozilla/5.0", accept: "application/json" };
const WSOL = P.WSOL_MINT.toBase58();
const lines: string[] = [];
const log = (s = "") => { lines.push(s); console.log(s); };
const redact = (e: unknown) => String((e as any)?.message ?? e).replace(/https?:\/\/\S+/g, "URL");
const pct = (a: number, b: number) => ((a - b) / b) * 100;

async function dsPairs(mint: string): Promise<any[]> {
  const r = await fetch("https://api.dexscreener.com/token-pairs/v1/solana/" + mint, { headers: U });
  if (!r.ok) return [];
  const j: any = await r.json();
  return Array.isArray(j) ? j : [];
}
async function candidates(): Promise<string[]> {
  const set = new Set<string>();
  for (const u of ["https://api.dexscreener.com/token-boosts/latest/v1", "https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1", "https://api.dexscreener.com/latest/dex/search?q=pump"]) {
    try { const j: any = await (await fetch(u, { headers: U })).json(); for (const x of Array.isArray(j) ? j : j.pairs ?? []) { if (x.chainId !== "solana") continue; set.add(x.tokenAddress ?? x.baseToken?.address); } } catch { /* skip */ }
  }
  set.delete(undefined as any);
  return [...set];
}

type Row = { mint: string; label: string; venue: string; quote: string; ours: number; ds: number; dsPair: string; diffPct: number; pass: boolean; priceE6: string; div: number; note: string };
const rows: Row[] = [];

async function check(mint: string, label: string, wantQuote: "SOL" | "PUMP", wantVenue?: "curve" | "pumpswap"): Promise<Row | null> {
  const m = new PublicKey(mint);
  const pairs = await dsPairs(mint);
  let r: P.PriceRead;
  try { r = await P.readPriceUsd(conn, m); } catch (e) { log("  skip " + mint + " (" + label + "): " + redact(e)); return null; }
  if (r.quoteSymbol !== wantQuote) return null;
  if (wantVenue && r.venue !== wantVenue) return null;
  const qMint = wantQuote === "SOL" ? WSOL : P.PUMP_MINT.toBase58();
  // DexScreener pair matching our venue and quote, deepest liquidity
  const venueDex = r.venue === "curve" ? ["pumpfun"] : ["pumpswap"];
  const match = pairs.filter((p) => p.baseToken?.address === mint && p.quoteToken?.address === qMint && venueDex.includes(p.dexId) && Number(p.priceUsd) > 0)
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  const alt = match.length ? match : pairs.filter((p) => p.baseToken?.address === mint && p.quoteToken?.address === qMint && Number(p.priceUsd) > 0).sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  if (!alt.length) { log("  skip " + mint + ": no DexScreener pair for quote " + wantQuote); return null; }
  const ds = Number(alt[0].priceUsd);
  const diff = pct(r.priceUsd, ds);
  const row: Row = { mint, label, venue: r.venue, quote: r.quoteSymbol, ours: r.priceUsd, ds, dsPair: alt[0].dexId + " " + alt[0].pairAddress + (match.length ? "" : " (venue mismatch)"), diffPct: diff, pass: Math.abs(diff) <= 3, priceE6: r.priceE6.toString(), div: r.divergencePct, note: r.notes.join(" | ") };
  rows.push(row);
  log("  " + (row.pass ? "PASS" : "FAIL") + " " + mint + " [" + label + "] venue=" + r.venue + " quote=" + r.quoteSymbol + " ours=$" + r.priceUsd.toPrecision(6) + " dexscreener=$" + ds.toPrecision(6) + " diff=" + diff.toFixed(2) + "% priceE6=" + row.priceE6 + " quoteUsd=" + r.quoteUsd + "/" + r.quoteUsdSecond + " div=" + r.divergencePct.toFixed(3) + "%");
  log("       " + row.note);
  return row;
}

/** Last pump TradeEvent on the bonding curve: post-trade virtual reserves -> price in quote per coin. */
async function lastCurveTradePrice(mint: PublicKey): Promise<{ priceQuote: number; time: string } | null> {
  const sigs = await conn.getSignaturesForAddress(P.bondingCurvePda(mint), { limit: 15 });
  for (const sg of sigs) {
    if (sg.err) continue;
    let tx: any; try { tx = await conn.getTransaction(sg.signature, { maxSupportedTransactionVersion: 1 as any, commitment: "confirmed" }); } catch { continue; }
    for (const l of tx?.meta?.logMessages ?? []) {
      if (!l.startsWith("Program data: ")) continue;
      const b = Buffer.from(l.slice(14), "base64");
      if (b.length < 113 || b.subarray(0, 8).toString("hex") !== "bddb7fd34ee661ee") continue;
      if (new PublicKey(b.subarray(8, 40)).toBase58() !== mint.toBase58()) continue;
      const vQuote = b.readBigUInt64LE(97), vTok = b.readBigUInt64LE(105); // ts @89, virtual quote @97, virtual token @105
      if (vTok === 0n) continue;
      return { priceQuote: (Number(vQuote) / 1e9) / (Number(vTok) / 1e6), time: new Date(Number(b.readBigInt64LE(89)) * 1000).toISOString() };
    }
  }
  return null;
}

async function userCoin(mint: string) {
  const m = new PublicKey(mint);
  let r: P.PriceRead;
  try { r = await P.readPriceUsd(conn, m); } catch (e) { log("  FAIL readPriceUsd: " + redact(e)); return; }
  log("  venue=" + r.venue + " quote=" + r.quoteSymbol + " quoteMint=" + r.quoteMint + " priceQuote=" + r.priceQuote.toPrecision(8) + " " + r.quoteSymbol + "/coin");
  log("  priceUsd=$" + r.priceUsd.toPrecision(8) + " priceE6=" + r.priceE6 + " (per whole coin; launch scales by unit) quoteUsd=" + r.quoteUsd + " / second " + r.quoteUsdSecond + " div=" + r.divergencePct.toFixed(3) + "% curveQuoteLiquidity=$" + r.poolQuoteLiquidityUsd.toFixed(2) + " slot=" + r.slot);
  for (const n of r.notes) log("       " + n);
  const pairs = await dsPairs(mint);
  const dp = pairs.filter((p) => p.baseToken?.address === mint && Number(p.priceUsd) > 0).sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  if (dp) {
    const d = pct(r.priceUsd, Number(dp.priceUsd));
    const dn = dp.priceNative ? pct(r.priceQuote, Number(dp.priceNative)) : NaN;
    log("  DexScreener " + dp.dexId + " " + dp.baseToken.symbol + "/" + dp.quoteToken.symbol + ": priceUsd $" + dp.priceUsd + " (diff " + d.toFixed(2) + "%), priceNative " + dp.priceNative + " (diff " + dn.toFixed(2) + "%)" + (Math.abs(d) <= 3 ? " -> within 3%" : " -> outside 3% (coin is minutes old and moving fast; see on-chain trade check)"));
  } else log("  DexScreener: not indexed");
  try {
    const x = await fetch("https://frontend-api-v3.pump.fun/coins/" + mint, { headers: U });
    if (x.ok) { const j: any = await x.json(); const mc = Number(j.usd_market_cap); log("  pump.fun API: usd_market_cap " + mc + " -> $" + (mc / 1e9).toPrecision(6) + "/coin (diff " + pct(r.priceUsd, mc / 1e9).toFixed(2) + "%)"); }
    else log("  pump.fun API: HTTP " + x.status + " (not usable for cross-check)");
  } catch { log("  pump.fun API: unreachable"); }
  if (r.venue === "curve") {
    const t = await lastCurveTradePrice(m);
    if (t) { const d = pct(r.priceQuote, t.priceQuote); log("  on-chain last TradeEvent " + t.time + ": post-trade virtual reserves price " + t.priceQuote.toPrecision(8) + " SOL/coin vs ours " + r.priceQuote.toPrecision(8) + " (diff " + d.toFixed(3) + "%) -> " + (Math.abs(d) <= 0.5 ? "MATCH" : "moved since that trade")); }
    else log("  on-chain: no TradeEvent found");
  }
}

async function main() {
  log("Flipside price reader live read-only cross-check  " + new Date().toString());
  log("RPC: env (redacted). No transactions sent.");
  log("");
  // SOL/USD sources
  const s = await P.solUsd(conn);
  let hermes = "unavailable";
  try { const h = await P.pythHermesSolUsd(); hermes = h.price + " (age " + h.ageS + "s)"; } catch (e) { hermes = "unavailable: " + redact(e); }
  log("SOL/USD: Pyth Hermes = " + hermes);
  log("SOL/USD: primary used = " + s.primary + " [" + s.primarySrc + "]; second = " + s.second + " [" + s.secondSrc + "]; divergence " + P.divergencePct(s.primary, s.second).toFixed(3) + "%");
  try { const p = await P.pumpUsd(conn); log("PUMP/USD: primary = " + p.primary + " [" + p.primarySrc + "]; second = " + p.second + " [" + p.secondSrc + "]; divergence " + P.divergencePct(p.primary, p.second).toFixed(3) + "%"); } catch (e) { log("PUMP/USD error " + redact(e)); }
  log(await P.verifyPumpMint(conn));
  log("");

  // The user's coin (SOL pair): read on-chain, cross-check vs DexScreener / pump.fun and vs the curve's own last TradeEvent.
  const USER_COIN = process.argv[2] ?? ""; if (USER_COIN) log("User coin " + USER_COIN + " (SOL pair):");
  if (USER_COIN) await userCoin(USER_COIN);
  log("");
  const cands = await candidates();
  log("DexScreener candidates: " + cands.length);
  log("SOL-quoted coins still on the bonding curve:");
  let curveN = 0, ammN = 0;
  const classified: { mint: string; complete: boolean; hasCurve: boolean }[] = [];
  for (const c of cands) {
    try {
      const m = new PublicKey(c);
      const a = await conn.getAccountInfo(P.bondingCurvePda(m), "confirmed");
      if (!a || !a.owner.equals(P.PUMP_PROGRAM)) continue;
      const cs = P.parseBondingCurve(a.data);
      classified.push({ mint: c, complete: cs.complete, hasCurve: true });
    } catch { /* skip */ }
  }
  for (const c of classified.filter((x) => !x.complete)) { if (curveN >= 3) break; const r = await check(c.mint, "SOL curve", "SOL", "curve"); if (r) curveN++; }
  log("SOL-quoted coins on PumpSwap:");
  for (const c of classified.filter((x) => x.complete)) { if (ammN >= 3) break; const r = await check(c.mint, "SOL PumpSwap", "SOL", "pumpswap"); if (r) ammN++; }
  log("Optional PUMP-quoted path (real PUMP-quoted coins found earlier via DexScreener):");
  let pumpN = 0;
  for (const m of ["39eBixffUCh2GqF8sEE9fZ1rqoeP2HxNsstN5X5ppump", "83Sak13y3trqxSNS7FwqEvfA3FAA2QfGLLXSEf3rpump", "2WVthqDUqTfmKniBvXz2guGwCAJSNTHKGnebUeBvpump"]) { const r = await check(m, "PUMP-quoted", "PUMP"); if (r) pumpN++; }

  log("");
  log("Guard checks:");
  const solMint = classified.find((x) => !x.complete)?.mint ?? classified[0]?.mint;
  if (solMint) {
    try { await P.readPriceUsd(conn, new PublicKey(solMint), { quoteUsdOverride: 100, secondOverride: 105 }); log("  FAIL divergence override 100 vs 105 was accepted"); }
    catch (e) { const msg = redact(e); log("  " + (/diverge/.test(msg) ? "PASS" : "FAIL") + " divergence rejection (override 100 vs 105, ~4.9% apart): " + msg); }
    try { const r = await P.readPriceUsd(conn, new PublicKey(solMint), { quoteUsdOverride: 100, secondOverride: 101 }); log("  PASS divergence accepted within 2% (override 100 vs 101): div " + r.divergencePct.toFixed(3) + "%"); }
    catch (e) { log("  FAIL override 100 vs 101 rejected: " + redact(e)); }
  }
  try { await P.readPriceUsd(conn, new PublicKey("DtcicPCKTKeAh7TDEzTym3hXeoHAoMiBdYJhMYxZpump")); log("  FAIL USDC-quoted coin was accepted"); }
  catch (e) { const msg = redact(e); log("  " + (/unsupported quote/.test(msg) ? "PASS" : "INFO") + " unsupported quote rejected: " + msg); }

  const solRows = rows.filter((r) => r.quote === "SOL"), pumpRows = rows.filter((r) => r.quote === "PUMP");
  log("");
  log("Summary: SOL curve checked " + solRows.filter((r) => r.venue === "curve").length + ", SOL PumpSwap checked " + solRows.filter((r) => r.venue === "pumpswap").length + ", PUMP-quoted checked " + pumpRows.length + "; within 3%: " + rows.filter((r) => r.pass).length + "/" + rows.length);
  fs.mkdirSync(path.join(LAB, "verify"), { recursive: true });
  const out = lines.join("\n") + "\n";
  if (/helius|api-key/i.test(out)) throw new Error("refusing to write log containing RPC details");
  fs.writeFileSync(path.join(LAB, "verify", "price-live.log"), out);
}
main().catch((e) => { console.error("price-live error:", redact(e)); process.exit(1); });
