/** Shared helpers for the Flipside soft-launch scripts. Never logs RPC URLs, key material or env secrets. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Connection, Keypair, PublicKey, Transaction, type VersionedTransaction } from "@solana/web3.js";
import * as F from "../flipside-client.js";

export const LAB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SITE = path.resolve(LAB, "..", "site");
export const FORK_RPC = "http://127.0.0.1:8899";
export const LAUNCH_WALLET_PUBKEY = "6AG2hdWMXLHvS6tf7b2h5UhfnGDGsGnjqnhTizkgmEG6";

export type Cluster = "fork" | "mainnet";
export function rpcUrl(cluster: Cluster): string {
  if (cluster === "fork") return FORK_RPC;
  const u = process.env.HELIUS_RPC_URL || process.env.MAINNET_RPC;
  if (!u) throw new Error("mainnet RPC env (HELIUS_RPC_URL / MAINNET_RPC) is not set");
  return u;
}
export const redact = (s: unknown) => String(s instanceof Error ? s.message : s).replace(/https?:\/\/[^\s"')]+/g, "<url>");

export function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(name + "="));
  return eq ? eq.slice(name.length + 1) : undefined;
}
export const hasFlag = (argv: string[], name: string) => argv.includes(name);

/** Load a keypair file without ever printing its contents. */
export function loadKeypair(file: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}
export function pubkeyOfFile(file: string): PublicKey { return loadKeypair(file).publicKey; }

/** Generate a fresh keypair file (chmod 600) if missing; returns its public key only. */
export function ensureKeypairFile(file: string): { pubkey: PublicKey; created: boolean } {
  if (fs.existsSync(file)) { fs.chmodSync(file, 0o600); return { pubkey: pubkeyOfFile(file), created: false }; }
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return { pubkey: kp.publicKey, created: true };
}

/** Price module: the real launch/price.mts when present, else the local stub (same API). */
export async function loadPriceModule(): Promise<{ mod: any; source: "price.mts" | "price-stub.mts" }> {
  const real = path.join(LAB, "launch", "price.mts");
  if (fs.existsSync(real)) return { mod: await import("./price.mjs").catch(() => import("./price.mts" as string)), source: "price.mts" };
  return { mod: await import("./price-stub.mjs").catch(() => import("./price-stub.mts" as string)), source: "price-stub.mts" };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const fmtUsd = (e6: bigint) => (Number(e6) / 1e6).toFixed(6);
export const sol = (lamports: bigint | number) => (Number(lamports) / 1e9).toFixed(9);

export interface SendResult { ok: boolean; sig?: string; err?: any; logs: string[]; cu?: number; simulatedOnly: boolean }

/**
 * Simulate a built tx; if send=true also sign + send + confirm. Retries transient sim errors.
 * signers: all keypairs that must sign (fee payer included).
 */
export async function simOrSend(conn: Connection, b: F.BuiltTx, signers: Keypair[], send: boolean, label = b.label): Promise<SendResult> {
  for (let attempt = 0; ; attempt++) {
    const tx: Transaction = b.tx;
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    tx.signatures = [];
    const need = new Set([tx.feePayer!.toBase58(), ...b.signers.map((s) => s.publicKey.toBase58()), ...b.extraRequiredSigners.map((k) => k.toBase58())]);
    const all = [...signers, ...b.signers].filter((s, i, arr) => arr.findIndex((x) => x.publicKey.equals(s.publicKey)) === i);
    const missing = [...need].filter((k) => !all.some((s) => s.publicKey.toBase58() === k));
    if (missing.length) return { ok: false, err: "missing signer(s) " + missing.join(","), logs: [], simulatedOnly: !send };
    tx.sign(...all.filter((s) => need.has(s.publicKey.toBase58())));
    let sim;
    try { sim = await conn.simulateTransaction(tx); }
    catch (e) { if (attempt < 4) { await sleep(800); continue; } return { ok: false, err: redact(e), logs: [], simulatedOnly: !send }; }
    const logs = sim.value.logs ?? [];
    if (sim.value.err) {
      if (attempt < 5 && /Custom":(106|122|126)|BlockhashNotFound/.test(JSON.stringify(sim.value.err))) { await sleep(800); continue; }
      return { ok: false, err: sim.value.err, logs, cu: sim.value.unitsConsumed, simulatedOnly: true };
    }
    if (!send) return { ok: true, logs, cu: sim.value.unitsConsumed, simulatedOnly: true };
    try {
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
      const bh = await conn.getLatestBlockhash("confirmed");
      await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      return { ok: !t?.meta?.err, sig, logs: t?.meta?.logMessages ?? logs, cu: t?.meta?.computeUnitsConsumed, err: t?.meta?.err, simulatedOnly: false };
    } catch (e: any) {
      if (attempt < 5 && /0x(6a|7a|7e)|block height exceeded|Blockhash/i.test(String(e?.message))) { await sleep(800); continue; }
      return { ok: false, err: redact(e), logs: e?.logs ?? logs, simulatedOnly: false };
    }
  }
}
void (0 as unknown as VersionedTransaction);

/** Registry patch: produce the new text of site/api/_markets.ts with the entry added/replaced (by mint). */
export function patchRegistryText(src: string, entry: Record<string, unknown>): string {
  const m = src.match(/export const MARKETS: MarketEntry\[\] = (\[[\s\S]*?\]);/);
  if (!m) throw new Error("registry: MARKETS array not found");
  let list: any[] = [];
  const body = m[1].trim();
  if (body !== "[]") {
    // existing entries are TS object literals; evaluate only if it is plain JSON-like, otherwise refuse
    try { try { list = JSON.parse(body.replace(/,(\s*[\]}])/g, "$1")); } catch { list = JSON.parse(body.replace(/(\w+):/g, '"$1":').replace(/'/g, '"').replace(/,(\s*[\]}])/g, "$1")); } }
    catch { throw new Error("registry: existing MARKETS is not parseable; patch by hand"); }
  }
  const idx = list.findIndex((e) => e.mint === entry.mint);
  if (idx >= 0) {
    // update in place (keep position and any existing fields such as symbol), drop duplicates of the same mint
    const merged = { ...list[idx], ...entry };
    list = list.filter((e, i) => i === idx || e.mint !== entry.mint);
    list[list.findIndex((e) => e.mint === entry.mint)] = merged;
  } else list.unshift(entry);
  const lit = "[\n" + list.map((e) => "  " + JSON.stringify(e) + ",").join("\n") + "\n]";
  let out = src.replace(m[0], "export const MARKETS: MarketEntry[] = " + lit + ";");
  // make sure the local MarketEntry type knows every per-market field used by the entry (add only missing ones)
  const tm = out.match(/export type MarketEntry = \{[^}]*\};/);
  if (tm) {
    const missing = ["maxLeverage", "tradeCapUsd", "oiCapUsd", "imBps", "mmBps", "liqFeeBps", "maxMoveBps", "quote", "softLaunch", "unit", "openedAt"]
      .filter((k) => k in entry && !new RegExp("\\b" + k + "\\??:").test(tm[0]));
    if (missing.length) {
      const add = missing.map((k) => " " + k + "?: " + (typeof entry[k] === "number" ? "number" : typeof entry[k] === "boolean" ? "boolean" : "string") + ";").join("");
      out = out.replace(tm[0], tm[0].replace(/\s*\};$/, "") + ";" + add + " };");
    }
  }
  return out;
}

/**
 * Price unit for micro-priced coins. The core stores the oracle price as USD E6 per on-chain base unit, so a coin
 * worth ~$0.0000031 would be stored as 3 (huge rounding) and $100 of OI would exceed the core MAX_OI (1e7 base units).
 * unit = tokens per on-chain base unit (a power of ten, the site MarketEntry.unit). Smallest power of ten that
 * puts the on-chain price at >= $0.01 per base unit (E6 >= 10,000, i.e. rounding error <= 0.005%).
 */
export function chooseUnit(priceUsdPerToken: number): number {
  if (!(priceUsdPerToken > 0)) throw new Error("chooseUnit: price must be > 0");
  let unit = 1;
  while (priceUsdPerToken * unit < 0.01 && unit < 1e12) unit *= 10;
  return unit;
}
/** On-chain oracle price (USD E6 per base unit) = USD per token x unit. */
export const oraclePriceE6 = (priceUsdPerToken: number, unit: number) => BigInt(Math.round(priceUsdPerToken * unit * 1e6));
