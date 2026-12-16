// Thin browser layer over protocol/flipside-client: builds unsigned txs, the user's wallet signs and sends.
import { Connection, PublicKey, type Transaction } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useCallback, useState } from "react";
import * as fc from "../protocol/flipside-client";
import { RPC } from "../wallet";
import type { MarketEntry } from "../protocol";

export const MIN_USD = 5; // UI minimum for margin, deposits and LP deposits
export const SLIPPAGE_BPS = 150n; // limit price band around the on-chain mark
export const conn = new Connection(RPC || "https://api.mainnet-beta.solana.com", "confirmed");
export const E6 = 1_000_000n;
/** Each market's own limits. Falls back to general defaults when a registry entry has no overrides. */
export function capsOf(m?: MarketEntry | null) {
  return { maxLev: m?.maxLeverage ?? 10, tradeCapUsd: m?.tradeCapUsd ?? null, oiCapUsd: m?.oiCapUsd ?? null, mmBps: m?.mmBps ?? 600, soft: !!(m?.softLaunch || m?.tradeCapUsd) };
}
export const toE6 = (usd: number) => BigInt(Math.round(usd * 1e6));
export const fromE6 = (v: bigint | null | undefined) => (v == null ? 0 : Number(v) / 1e6);
export const unitOf = (m?: Pick<MarketEntry, "unit"> | null) => m?.unit ?? 1; // tokens per on-chain base unit
export const pxUsd = (markE6: bigint | null | undefined, m?: Pick<MarketEntry, "unit"> | null) => fromE6(markE6) / unitOf(m);
export const target = (m: MarketEntry): fc.TradeTarget => fc.targetOf(m);
export const progs = (m: MarketEntry) => fc.programsOf(m);
export const tradable = (m?: MarketEntry | null): m is MarketEntry => fc.isMarketLive(m);

export function niceError(e: any): string {
  const s = String(e?.message ?? e ?? "");
  if (/User rejected|rejected the request/i.test(s)) return "You cancelled it in your wallet.";
  if (/insufficient lamports|Attempt to debit/i.test(s)) return "Not enough SOL for fees and account rent.";
  if (/insufficient funds|custom program error: 0x1"/i.test(s)) return "Not enough USDC in your wallet.";
  if (/stale/i.test(s)) return "The price feed is catching up. Try again in a few seconds.";
  if (/blockhash/i.test(s)) return "The network was slow. Please try again.";
  return s.length > 160 ? s.slice(0, 160) + "..." : s || "Something went wrong.";
}

/** Sign + send a BuiltTx with the connected wallet, then wait for confirmation. */
export function useSend() {
  const { publicKey, sendTransaction } = useWallet();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; sig?: string } | null>(null);
  const run = useCallback(async (label: string, build: (owner: PublicKey) => Promise<fc.BuiltTx>) => {
    if (!publicKey) return null;
    setBusy(label); setMsg(null);
    try {
      const b = await build(publicKey);
      const tx: Transaction = b.tx;
      const sim = await conn.simulateTransaction(tx, b.signers.length ? b.signers : undefined).catch(() => null);
      if (sim?.value?.err) { const logs = (sim.value.logs ?? []).slice(-3).join(" "); throw new Error("Simulation failed: " + JSON.stringify(sim.value.err) + (logs ? " · " + logs : "")); }
      const sig = await sendTransaction(tx, conn, { signers: b.signers, skipPreflight: false });
      const bh = await conn.getLatestBlockhash("confirmed");
      const res = await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      if (res.value.err) throw new Error("Transaction failed: " + JSON.stringify(res.value.err));
      setMsg({ ok: true, text: label + " confirmed.", sig }); return sig;
    } catch (e) { setMsg({ ok: false, text: niceError(e) }); return null; }
    finally { setBusy(null); }
  }, [publicKey, sendTransaction]);
  return { run, busy, msg, setMsg };
}

export async function usdcBalance(owner: PublicKey) {
  try { const r = await conn.getTokenAccountBalance(fc.usdcAta(owner), "confirmed"); return Number(r.value.uiAmount ?? 0); } catch { return 0; }
}
export { fc };
