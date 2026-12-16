/**
 * LOCAL STUB of launch/price.mts (same API), used only until the real module lands. Delete once price.mts exists.
 * Reads the pump.fun bonding curve (quote mint at byte 83 when len >= 115; default key / WSOL = SOL) and converts to USD.
 * Quote USD: SOL -> Pyth SOL/USD account if present else Coinbase; PUMP -> override (stub has no PUMP oracle).
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";

export const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMP_MINT = new PublicKey("pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn");
export const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const PYTH = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

export interface PriceRead {
  mint: string; venue: "curve" | "pumpswap"; quoteMint: string; quoteSymbol: "SOL" | "PUMP" | "OTHER";
  priceQuote: number; quoteUsd: number; quoteUsdSecond: number | null; divergencePct: number | null;
  priceUsd: number; priceE6: bigint; poolQuoteLiquidityUsd: number | null; slot: number; notes: string[];
}
export interface PriceOpts { quoteUsdOverride?: number; secondOverride?: number; maxDivergencePct?: number }

async function solUsd(): Promise<number> {
  const r = await fetch("https://api.exchange.coinbase.com/products/SOL-USD/ticker", { headers: { "user-agent": "flipside-keeper" } });
  if (!r.ok) throw new Error("coinbase " + r.status);
  return Number(((await r.json()) as any).price);
}
void PYTH;

export async function readPriceUsd(conn: Connection, mint: PublicKey | string, opts: PriceOpts = {}): Promise<PriceRead> {
  const m = new PublicKey(mint);
  const notes: string[] = ["price source: LOCAL STUB launch/price-stub.mts"];
  const bc = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), m.toBuffer()], PUMP_PROGRAM)[0];
  const [curve, mintInfo, slot] = await Promise.all([conn.getAccountInfo(bc, "confirmed"), conn.getAccountInfo(m, "confirmed"), conn.getSlot("confirmed")]);
  if (!curve) throw new Error("stub: bonding curve not found for " + m.toBase58());
  const d = Buffer.from(curve.data);
  const baseDec = mintInfo ? mintInfo.data[44] : 6;
  const vTok = d.readBigUInt64LE(8), vQuote = d.readBigUInt64LE(16);
  let quoteMint = PublicKey.default;
  if (d.length >= 115) quoteMint = new PublicKey(d.subarray(83, 115));
  const isSol = quoteMint.equals(PublicKey.default) || quoteMint.equals(WSOL);
  const quoteSymbol: PriceRead["quoteSymbol"] = isSol ? "SOL" : quoteMint.equals(PUMP_MINT) ? "PUMP" : "OTHER";
  let quoteDec = 9;
  if (!isSol) { const qi = await conn.getAccountInfo(quoteMint, "confirmed"); quoteDec = qi ? qi.data[44] : 6; }
  const priceQuote = (Number(vQuote) / 10 ** quoteDec) / (Number(vTok) / 10 ** baseDec);
  let quoteUsd: number, second: number | null = null;
  if (opts.quoteUsdOverride != null) { quoteUsd = opts.quoteUsdOverride; notes.push("quoteUsdOverride used"); }
  else if (quoteSymbol === "SOL") quoteUsd = await solUsd();
  else throw new Error("stub: no USD source for quote " + quoteSymbol + " (pass quoteUsdOverride)");
  if (opts.secondOverride != null) second = opts.secondOverride;
  const divergencePct = second != null ? Math.abs(quoteUsd - second) / second * 100 : null;
  if (divergencePct != null && divergencePct > (opts.maxDivergencePct ?? 3)) throw new Error("quote USD divergence " + divergencePct.toFixed(2) + "% exceeds limit");
  const priceUsd = priceQuote * quoteUsd;
  return { mint: m.toBase58(), venue: "curve", quoteMint: (isSol ? WSOL : quoteMint).toBase58(), quoteSymbol, priceQuote, quoteUsd, quoteUsdSecond: second, divergencePct, priceUsd, priceE6: BigInt(Math.round(priceUsd * 1e6)), poolQuoteLiquidityUsd: null, slot, notes };
}

export function twap5m(samples: { t: number; priceUsd: number }[], now: number): number {
  if (!samples.length) throw new Error("twap5m: no samples");
  const s = [...samples].sort((a, b) => a.t - b.t);
  const start = now - 300_000;
  let acc = 0, total = 0;
  for (let i = 0; i < s.length; i++) {
    const from = Math.max(s[i].t, start), to = Math.min(i + 1 < s.length ? s[i + 1].t : now, now);
    if (to <= from) continue;
    acc += s[i].priceUsd * (to - from); total += to - from;
  }
  return total === 0 ? s[s.length - 1].priceUsd : acc / total;
}

export function clampStep(prevE6: bigint, targetE6: bigint, maxMoveBps: number | bigint): bigint {
  const maxDiff = (prevE6 * BigInt(maxMoveBps)) / 10_000n;
  if (targetE6 > prevE6) return targetE6 - prevE6 > maxDiff ? prevE6 + maxDiff : targetE6;
  return prevE6 - targetE6 > maxDiff ? prevE6 - maxDiff : targetE6;
}
