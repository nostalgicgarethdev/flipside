/**
 * Flipside price reader for pump.fun coins (read-only; sends nothing).
 * DEFAULT path: SOL-quoted coins (bonding curve or PumpSwap pool quoted in SOL) -> SOL/USD.
 * Optional secondary path: $PUMP-quoted coins -> PUMP/USD. The quote mint is always read from account data.
 *
 * Venue + quote detection (verified on mainnet, Dec 2026):
 *  - Bonding curve PDA ["bonding-curve", mint] under pump 6EF8...F6P. Layout (pump IDL "BondingCurve"):
 *      8  virtual_token_reserves u64 | 16 virtual_quote_reserves u64 | 24 real_token_reserves u64
 *      32 real_quote_reserves u64   | 40 token_total_supply u64     | 48 complete bool
 *      49 creator pubkey            | 81 is_mayhem_mode | 82 is_cashback_coin
 *      83 quote_mint pubkey (32 bytes, 83..115)
 *    Legacy curves are shorter than 115 bytes and have no quote_mint field -> SOL.
 *    On quote-aware curves a SOL-quoted coin stores Pubkey::default() (11111...1) at 83, PUMP-quoted coins store the PUMP mint.
 *  - PumpSwap pool (pAMM...XEA), Pool layout: 43 base_mint | 75 quote_mint | 139 base vault | 171 quote vault | 203 lp_supply
 *      245 virtual_quote_reserves i128 (appended). Price uses EFFECTIVE quote reserves = quote vault + virtual_quote_reserves
 *      (pump docs "Quoting: effective quote reserves"; confirmed against recent SellEvents on PUMP-quoted pools).
 *
 * USD conversion: quote detected, never assumed. SOL -> SOL/USD (Pyth Hermes; if Hermes is unavailable, the Pyth
 * SOL/USD on-chain price account) vs Coinbase SOL-USD. PUMP -> PUMP/USD from the deep PumpSwap PUMP/USDC pool 2uF4...
 * vs Coinbase PUMP-USD. Two sources must agree within maxDivergencePct (default 2).
 * PumpSwap pool discovery: canonical pool PDA ["pool", u16 0, pool-authority(pump PDA ["pool-authority", mint]), mint, quote]
 * for quote = WSOL and quote = PUMP (plus the reversed order), then getProgramAccountsV2 fallback.
 */
import { Connection, PublicKey } from "@solana/web3.js";

export const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMPSWAP_PROGRAM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
export const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
/** $PUMP (pump.fun token): Token-2022 mint, metadata name "Pump", symbol "PUMP", 6 decimals. Verified on-chain. */
export const PUMP_MINT = new PublicKey("pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn");
export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/** Deepest PUMP pool: PumpSwap PUMP/USDC, ~3.7B PUMP + ~8.8M USDC (~$17.5M). */
export const PUMP_USDC_POOL = new PublicKey("2uF4Xh61rDwxnG9woyxsVQP7zuA6kLFpb3NvnRQeoiSd");
const DEFAULT_PUBKEY = new PublicKey("11111111111111111111111111111111");
const PYTH_SOL_USD = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
const PYTH_SOL_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

export const CURVE_QUOTE_MINT_OFFSET = 83;

export type PriceRead = { mint: string; venue: "curve" | "pumpswap"; quoteMint: string; quoteSymbol: "SOL" | "PUMP" | "OTHER"; priceQuote: number /* quote tokens per 1 coin, UI units */; quoteUsd: number; quoteUsdSecond: number; divergencePct: number; priceUsd: number; priceE6: bigint /* USD per 1 whole coin x 1e6 */; poolQuoteLiquidityUsd: number; slot: number; notes: string[] };

export type ReadOpts = { quoteUsdOverride?: number; secondOverride?: number; maxDivergencePct?: number /* default 2 */ };

// ---------------------------------------------------------------- pure helpers

export const bondingCurvePda = (mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM)[0];

export function quoteSymbolOf(q: PublicKey | string): "SOL" | "PUMP" | "OTHER" {
  const s = typeof q === "string" ? q : q.toBase58();
  if (s === WSOL_MINT.toBase58() || s === DEFAULT_PUBKEY.toBase58()) return "SOL";
  if (s === PUMP_MINT.toBase58()) return "PUMP";
  return "OTHER";
}

export interface CurveState { vTok: bigint; vQuote: bigint; rTok: bigint; rQuote: bigint; complete: boolean; quoteMint: PublicKey; legacy: boolean }
export function parseBondingCurve(data: Uint8Array): CurveState {
  const d = Buffer.from(data);
  if (d.length < 49) throw new Error("bonding curve account too short");
  const legacy = d.length < CURVE_QUOTE_MINT_OFFSET + 32;
  return {
    vTok: d.readBigUInt64LE(8), vQuote: d.readBigUInt64LE(16), rTok: d.readBigUInt64LE(24), rQuote: d.readBigUInt64LE(32),
    complete: d[48] === 1, quoteMint: legacy ? DEFAULT_PUBKEY : new PublicKey(d.subarray(CURVE_QUOTE_MINT_OFFSET, CURVE_QUOTE_MINT_OFFSET + 32)), legacy,
  };
}

export interface PoolState { index: number; baseMint: PublicKey; quoteMint: PublicKey; baseVault: PublicKey; quoteVault: PublicKey; virtualQuote: bigint }
export function parsePool(data: Uint8Array): PoolState {
  const d = Buffer.from(data);
  if (d.length < 203) throw new Error("PumpSwap pool account too short");
  let virtualQuote = 0n;
  if (d.length >= 261) virtualQuote = d.readBigUInt64LE(245) + (d.readBigInt64LE(253) << 64n); // i128 LE
  return {
    index: d.readUInt16LE(9), baseMint: new PublicKey(d.subarray(43, 75)), quoteMint: new PublicKey(d.subarray(75, 107)),
    baseVault: new PublicKey(d.subarray(139, 171)), quoteVault: new PublicKey(d.subarray(171, 203)), virtualQuote,
  };
}

export const tokenAmount = (d: Uint8Array) => Buffer.from(d).readBigUInt64LE(64);
export const mintDecimals = (d: Uint8Array) => Buffer.from(d)[44];

/** UI price: quote units per 1 base unit. */
export function uiRatio(quoteRaw: bigint, quoteDec: number, baseRaw: bigint, baseDec: number): number {
  if (baseRaw <= 0n) throw new Error("empty base reserves");
  return (Number(quoteRaw) / 10 ** quoteDec) / (Number(baseRaw) / 10 ** baseDec);
}

/** Curve spot price in quote per coin (UI units) from virtual reserves. */
export function curvePriceQuote(c: Pick<CurveState, "vTok" | "vQuote">, coinDec: number, quoteDec: number): number {
  if (c.vTok <= 0n || c.vQuote <= 0n) throw new Error("curve has empty virtual reserves");
  return uiRatio(c.vQuote, quoteDec, c.vTok, coinDec);
}

/**
 * PumpSwap spot price of the coin in quote units (UI), using effective quote reserves.
 * Handles inverted pools (coin stored as the pool's quote side).
 */
export function poolPriceQuote(p: { coinIsBase: boolean; baseAmt: bigint; quoteAmt: bigint; virtualQuote: bigint; baseDec: number; quoteDec: number }): { priceQuote: number; quoteSideRaw: bigint } {
  const effQuote = p.quoteAmt + p.virtualQuote;
  if (effQuote <= 0n || p.baseAmt <= 0n) throw new Error("pool has empty reserves");
  if (p.coinIsBase) return { priceQuote: uiRatio(effQuote, p.quoteDec, p.baseAmt, p.baseDec), quoteSideRaw: p.quoteAmt };
  // coin is the pool quote side: price of coin in base units = base / effective quote
  return { priceQuote: uiRatio(p.baseAmt, p.baseDec, effQuote, p.quoteDec), quoteSideRaw: p.baseAmt };
}

export function divergencePct(a: number, b: number): number {
  if (!(a > 0) || !(b > 0)) return Infinity;
  return (Math.abs(a - b) / ((a + b) / 2)) * 100;
}

export function usdToE6(priceUsd: number): bigint {
  if (!Number.isFinite(priceUsd) || priceUsd < 0) throw new Error("bad usd price");
  // scale via string-free math but avoid fp drift on the 7th digit
  return BigInt(Math.round(priceUsd * 1e6));
}

/** Time-weighted average over the last 5 minutes. Each sample holds until the next one (last holds until now). */
export function twap5m(samples: { t: number; priceUsd: number }[], now: number): number {
  const win = 5 * 60_000;
  const s = samples.filter((x) => Number.isFinite(x.priceUsd) && x.priceUsd > 0 && x.t <= now).sort((a, b) => a.t - b.t);
  if (!s.length) return NaN;
  const start = now - win;
  let acc = 0, total = 0;
  for (let i = 0; i < s.length; i++) {
    const from = Math.max(s[i].t, start);
    const to = Math.min(i + 1 < s.length ? s[i + 1].t : now, now);
    if (to <= from) continue;
    acc += s[i].priceUsd * (to - from);
    total += to - from;
  }
  if (total === 0) return s[s.length - 1].priceUsd; // e.g. a single sample exactly at now
  return acc / total;
}

/** Moves from prev toward target by at most maxMoveBps of prev. */
export function clampStep(prevE6: bigint, targetE6: bigint, maxMoveBps: number): bigint {
  if (prevE6 <= 0n) return targetE6;
  const bps = BigInt(Math.max(0, Math.floor(maxMoveBps)));
  const maxDiff = (prevE6 * bps) / 10_000n;
  if (targetE6 > prevE6) return targetE6 - prevE6 > maxDiff ? prevE6 + maxDiff : targetE6;
  return prevE6 - targetE6 > maxDiff ? prevE6 - maxDiff : targetE6;
}

// ---------------------------------------------------------------- USD sources

async function getJson(url: string, ms = 9000): Promise<any> {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { headers: { "user-agent": "flipside-price-reader", accept: "application/json" }, signal: c.signal }); if (!r.ok) throw new Error("http " + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

export function parsePythSolUsd(info: { owner: PublicKey; data: Uint8Array } | null, nowS = Math.floor(Date.now() / 1000)) {
  if (!info || info.owner.toBase58() !== PYTH_RECEIVER) return null;
  const d = Buffer.from(info.data);
  if (d.length < 134 || d.subarray(41, 73).toString("hex") !== PYTH_SOL_FEED_ID) return null;
  const price = d.readBigInt64LE(73), expo = d.readInt32LE(89), pub = Number(d.readBigInt64LE(93));
  if (price <= 0n) return null;
  return { price: Number(price) * 10 ** expo, ageS: nowS - pub };
}

async function coinbaseSpot(sym: "SOL" | "PUMP"): Promise<number> {
  const j = await getJson("https://api.coinbase.com/v2/prices/" + sym + "-USD/spot");
  const v = Number(j?.data?.amount); if (!(v > 0)) throw new Error("coinbase bad price"); return v;
}
async function jupiterPrice(mint: PublicKey): Promise<number> {
  const j = await getJson("https://lite-api.jup.ag/price/v3?ids=" + mint.toBase58());
  const v = Number(j?.[mint.toBase58()]?.usdPrice); if (!(v > 0)) throw new Error("jupiter bad price"); return v;
}

/** Pyth SOL/USD via Hermes (parsed latest update). Throws if unreachable / unauthorised / stale (>120 s). */
export async function pythHermesSolUsd(): Promise<{ price: number; ageS: number }> {
  const j = await getJson("https://hermes.pyth.network/v2/updates/price/latest?ids[]=" + PYTH_SOL_FEED_ID + "&parsed=true", 6000);
  const p = j?.parsed?.find((x: any) => String(x.id).replace(/^0x/, "") === PYTH_SOL_FEED_ID)?.price;
  if (!p) throw new Error("hermes: SOL/USD feed missing");
  const price = Number(p.price) * 10 ** Number(p.expo);
  const ageS = Math.floor(Date.now() / 1000) - Number(p.publish_time);
  if (!(price > 0)) throw new Error("hermes: bad price");
  if (ageS > 120) throw new Error("hermes: stale " + ageS + "s");
  return { price, ageS };
}

const redactMsg = (e: unknown) => String((e as any)?.message ?? e).replace(/https?:\/\/\S+/g, "URL").slice(0, 120);

/** On-chain PUMP/USD from the PumpSwap PUMP/USDC pool (effective quote reserves). */
export async function pumpUsdOnchain(conn: Connection): Promise<{ price: number; poolQuoteUsd: number }> {
  const pi = await conn.getAccountInfo(PUMP_USDC_POOL, "confirmed");
  if (!pi || !pi.owner.equals(PUMPSWAP_PROGRAM)) throw new Error("PUMP/USDC pool missing");
  const p = parsePool(pi.data);
  if (!p.baseMint.equals(PUMP_MINT) || !p.quoteMint.equals(USDC_MINT)) throw new Error("PUMP/USDC pool mints unexpected");
  const [bv, qv] = await conn.getMultipleAccountsInfo([p.baseVault, p.quoteVault], "confirmed");
  if (!bv || !qv) throw new Error("PUMP/USDC vaults missing");
  const b = tokenAmount(bv.data), q = tokenAmount(qv.data);
  const price = uiRatio(q + p.virtualQuote, 6, b, 6);
  return { price, poolQuoteUsd: Number(q) / 1e6 };
}

let pumpMintChecked = false;
/** Confirms PUMP_MINT on-chain: Token-2022 mint, 6 decimals, metadata symbol "PUMP", name "Pump". Cached per process. */
export async function verifyPumpMint(conn: Connection): Promise<string> {
  if (pumpMintChecked) return "PUMP mint verified on-chain (cached)";
  const a = await conn.getParsedAccountInfo(PUMP_MINT, "confirmed");
  const v: any = a.value; const info = v?.data?.parsed?.info;
  if (!v || !info || v.data?.parsed?.type !== "mint") throw new Error("PUMP mint account missing or not a mint");
  const md = (info.extensions ?? []).find((e: any) => e.extension === "tokenMetadata")?.state;
  if (info.decimals !== 6 || md?.symbol !== "PUMP") throw new Error("PUMP mint mismatch: decimals " + info.decimals + ", symbol " + md?.symbol);
  pumpMintChecked = true;
  return "PUMP mint " + PUMP_MINT.toBase58() + " verified on-chain (" + v.owner.toBase58().slice(0, 6) + "..., decimals 6, metadata " + md.name + "/" + md.symbol + ")";
}

export interface UsdQuote { primary: number; primarySrc: string; second: number; secondSrc: string }

/** SOL/USD: primary Pyth (Hermes, falling back to the Pyth on-chain account), second Coinbase (Jupiter only if Coinbase fails). */
export async function solUsd(conn: Connection): Promise<UsdQuote> {
  let primary = NaN, primarySrc = "";
  let hermesErr = "";
  try { const h = await pythHermesSolUsd(); primary = h.price; primarySrc = "Pyth Hermes SOL/USD (age " + h.ageS + "s)"; }
  catch (e) { hermesErr = redactMsg(e); }
  if (!Number.isFinite(primary)) {
    try { const p = parsePythSolUsd(await conn.getAccountInfo(PYTH_SOL_USD, "confirmed")); if (p && p.ageS <= 120) { primary = p.price; primarySrc = "Pyth SOL/USD on-chain account (age " + p.ageS + "s; Hermes unavailable: " + hermesErr + ")"; } } catch { /* next */ }
  }
  let second = NaN, secondSrc = "";
  try { second = await coinbaseSpot("SOL"); secondSrc = "Coinbase SOL-USD spot"; } catch { /* next */ }
  if (!Number.isFinite(primary)) {
    if (!Number.isFinite(second)) throw new Error("no SOL/USD source reachable");
    primary = second; primarySrc = secondSrc; second = NaN;
  }
  if (!Number.isFinite(second)) { try { second = await jupiterPrice(WSOL_MINT); secondSrc = "Jupiter price v3 SOL"; } catch { /* none */ } }
  if (!Number.isFinite(second)) throw new Error("no second SOL/USD source reachable");
  return { primary, primarySrc, second, secondSrc };
}

/** PUMP/USD (optional path): primary = deep on-chain PumpSwap PUMP/USDC pool, second = Coinbase PUMP-USD (Jupiter if Coinbase fails). */
export async function pumpUsd(conn: Connection): Promise<UsdQuote> {
  let primary = NaN, primarySrc = "";
  try { const p = await pumpUsdOnchain(conn); primary = p.price; primarySrc = "PumpSwap PUMP/USDC pool " + PUMP_USDC_POOL.toBase58() + " (USDC side $" + Math.round(p.poolQuoteUsd).toLocaleString("en-US") + ")"; } catch { /* next */ }
  let second = NaN, secondSrc = "";
  try { second = await coinbaseSpot("PUMP"); secondSrc = "Coinbase PUMP-USD spot"; } catch { /* next */ }
  if (!Number.isFinite(second)) { try { second = await jupiterPrice(PUMP_MINT); secondSrc = "Jupiter price v3 PUMP"; } catch { /* none */ } }
  if (!Number.isFinite(primary)) {
    try { primary = await jupiterPrice(PUMP_MINT); primarySrc = "Jupiter price v3 PUMP (pool read failed)"; } catch { /* none */ }
    if (primarySrc === secondSrc) throw new Error("no independent PUMP/USD sources");
  }
  if (!Number.isFinite(primary)) throw new Error("no PUMP/USD source reachable");
  if (!Number.isFinite(second)) throw new Error("no second PUMP/USD source reachable");
  return { primary, primarySrc, second, secondSrc };
}

// ---------------------------------------------------------------- venue reads

const u16le = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
export const poolAuthorityPda = (mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("pool-authority"), mint.toBuffer()], PUMP_PROGRAM)[0];
/** Canonical PumpSwap pool created by pump migration: ["pool", 0u16, pool_authority, base, quote]. */
export function canonicalPoolPda(base: PublicKey, quote: PublicKey, creator: PublicKey = poolAuthorityPda(base)): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("pool"), u16le(0), creator.toBuffer(), base.toBuffer(), quote.toBuffer()], PUMPSWAP_PROGRAM)[0];
}

async function rpcCall(conn: Connection, method: string, params: unknown[]): Promise<any> {
  const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j: any = await r.json();
  if (j.error) throw new Error(method + ": " + j.error.message);
  return j.result;
}

/** Fallback scan (only if no canonical pool exists): getProgramAccountsV2 with pagination; plain GPA is rejected by some providers. */
async function scanPools(conn: Connection, mint: PublicKey, notes: string[]): Promise<PublicKey[]> {
  const out: PublicKey[] = [];
  for (const off of [43, 75]) {
    let key: string | null | undefined = undefined;
    for (let page = 0; page < 20; page++) {
      const opts: any = { encoding: "base64", filters: [{ memcmp: { offset: off, bytes: mint.toBase58() } }], dataSlice: { offset: 0, length: 0 }, limit: 1000 };
      if (key) opts.paginationKey = key;
      let res: any;
      try { res = await rpcCall(conn, "getProgramAccountsV2", [PUMPSWAP_PROGRAM.toBase58(), opts]); }
      catch {
        try { const r = await conn.getProgramAccounts(PUMPSWAP_PROGRAM, { commitment: "confirmed", filters: opts.filters, dataSlice: { offset: 0, length: 0 } }); out.push(...r.map((x) => x.pubkey)); } catch (e) { notes.push("pool scan unavailable: " + redactMsg(e)); }
        break;
      }
      for (const x of res?.accounts ?? []) out.push(new PublicKey(x.pubkey));
      key = res?.paginationKey;
      if (!key) break;
    }
  }
  return out;
}

async function findPools(conn: Connection, mint: PublicKey, notes: string[]): Promise<{ pool: PublicKey; state: PoolState; canonical: boolean }[]> {
  const canon = [canonicalPoolPda(mint, WSOL_MINT), canonicalPoolPda(mint, PUMP_MINT), canonicalPoolPda(WSOL_MINT, mint, poolAuthorityPda(mint)), canonicalPoolPda(PUMP_MINT, mint, poolAuthorityPda(mint))];
  const infos = await conn.getMultipleAccountsInfo(canon, "confirmed");
  const out = new Map<string, { pool: PublicKey; state: PoolState; canonical: boolean }>();
  infos.forEach((a, i) => { if (a && a.owner.equals(PUMPSWAP_PROGRAM)) { try { out.set(canon[i].toBase58(), { pool: canon[i], state: parsePool(a.data), canonical: true }); } catch { /* skip */ } } });
  if (out.size) { notes.push("canonical PumpSwap pool PDA(s) found: " + out.size); return [...out.values()]; }
  notes.push("no canonical PumpSwap pool PDA; scanning program accounts");
  const keys = [...new Set((await scanPools(conn, mint, notes)).map((k) => k.toBase58()))];
  if (keys.length) {
    const accs = await conn.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k)), "confirmed");
    accs.forEach((a, i) => { if (a && a.owner.equals(PUMPSWAP_PROGRAM)) { try { out.set(keys[i], { pool: new PublicKey(keys[i]), state: parsePool(a.data), canonical: false }); } catch { /* skip */ } } });
  }
  return [...out.values()];
}

export async function readPriceUsd(conn: Connection, mint: PublicKey, opts: ReadOpts = {}): Promise<PriceRead> {
  const notes: string[] = [];
  const maxDiv = opts.maxDivergencePct ?? 2;
  const slot = await conn.getSlot("confirmed");
  const [curveInfo, mintInfo] = await conn.getMultipleAccountsInfo([bondingCurvePda(mint), mint], "confirmed");
  if (!mintInfo) throw new Error("mint not found: " + mint.toBase58());
  const coinDec = mintDecimals(mintInfo.data);

  let venue: PriceRead["venue"]; let quoteMint: PublicKey; let priceQuote = 0; let quoteSideUi = 0; let quoteDec = 6;

  const curve = curveInfo && curveInfo.owner.equals(PUMP_PROGRAM) ? parseBondingCurve(curveInfo.data) : null;
  if (curve && !curve.complete && curve.vTok > 0n) {
    venue = "curve";
    quoteMint = curve.quoteMint;
    const sym = quoteSymbolOf(quoteMint);
    if (sym === "OTHER") throw new Error("unsupported quote: " + quoteMint.toBase58());
    const realQuote = sym === "SOL" && (curve.legacy || quoteMint.equals(DEFAULT_PUBKEY)) ? WSOL_MINT : quoteMint;
    quoteDec = await decimalsOf(conn, realQuote, sym === "SOL" ? 9 : 6);
    priceQuote = curvePriceQuote(curve, coinDec, quoteDec);
    quoteSideUi = Number(curve.rQuote) / 10 ** quoteDec;
    notes.push("curve " + bondingCurvePda(mint).toBase58() + " len " + curveInfo!.data.length + (curve.legacy ? " (legacy, no quote_mint field -> SOL)" : ", quote_mint@83 " + quoteMint.toBase58()) + "; price = virtual_quote/virtual_token");
    quoteMint = realQuote;
  } else {
    venue = "pumpswap";
    if (curve) notes.push("curve complete -> PumpSwap"); else notes.push("no bonding curve account -> PumpSwap");
    const pools = await findPools(conn, mint, notes);
    const cands: { pool: PublicKey; priceQuote: number; quoteMint: PublicKey; liqUi: number; canonical: boolean; liqUsd?: number }[] = [];
    for (const { pool, state } of pools) {
      const coinIsBase = state.baseMint.equals(mint);
      const other = coinIsBase ? state.quoteMint : state.baseMint;
      if (!coinIsBase && !state.quoteMint.equals(mint)) continue;
      const sym = quoteSymbolOf(other);
      if (sym === "OTHER") { notes.push("skip pool " + pool.toBase58() + " quoted in " + other.toBase58()); continue; }
      const [bv, qv] = await conn.getMultipleAccountsInfo([state.baseVault, state.quoteVault], "confirmed");
      if (!bv || !qv) continue;
      const qd = await decimalsOf(conn, other, sym === "SOL" ? 9 : 6);
      const baseDec = coinIsBase ? coinDec : qd, quoteDecP = coinIsBase ? qd : coinDec;
      try {
        const r = poolPriceQuote({ coinIsBase, baseAmt: tokenAmount(bv.data), quoteAmt: tokenAmount(qv.data), virtualQuote: state.virtualQuote, baseDec, quoteDec: quoteDecP });
        // depth measured in the quote asset side, normalised to 6-dec PUMP-equivalent units is not needed: compare within same quote only
        cands.push({ pool, priceQuote: r.priceQuote, quoteMint: other, liqUi: Number(r.quoteSideRaw) / 10 ** qd, depthRaw: 0n, canonical: pools.find((x) => x.pool.equals(pool))?.canonical ?? false } as any);
        if (state.virtualQuote !== 0n) notes.push("pool " + pool.toBase58() + " virtual_quote_reserves " + state.virtualQuote.toString() + " included in price");
      } catch { /* empty pool */ }
    }
    if (!cands.length) {
      if (curve && quoteSymbolOf(curve.quoteMint) === "OTHER") throw new Error("unsupported quote: " + curve.quoteMint.toBase58());
      throw new Error("no SOL- or PUMP-quoted PumpSwap pool found for " + mint.toBase58());
    }
    // deepest by quote-side liquidity in USD (canonical pool wins ties)
    const usdCache = new Map<string, number>();
    for (const c of cands) {
      const cs = quoteSymbolOf(c.quoteMint);
      if (!usdCache.has(cs)) {
        let u = NaN;
        if (cs === "SOL" && opts.quoteUsdOverride !== undefined && cands.every((x) => quoteSymbolOf(x.quoteMint) === "SOL")) u = opts.quoteUsdOverride;
        if (cs === "PUMP" && opts.quoteUsdOverride !== undefined && cands.every((x) => quoteSymbolOf(x.quoteMint) === "PUMP")) u = opts.quoteUsdOverride;
        if (!Number.isFinite(u)) { try { u = (await (cs === "SOL" ? solUsd(conn) : pumpUsd(conn))).primary; } catch { u = cs === "SOL" ? 1e9 : 1; } }
        usdCache.set(cs, u);
      }
      c.liqUsd = c.liqUi * usdCache.get(cs)!;
    }
    cands.sort((a, b) => (b.liqUsd! - a.liqUsd!) || (Number(b.canonical) - Number(a.canonical)));
    const best = cands[0];
    quoteMint = best.quoteMint; priceQuote = best.priceQuote; quoteSideUi = best.liqUi;
    const bsym = quoteSymbolOf(quoteMint); quoteDec = await decimalsOf(conn, quoteMint, bsym === "SOL" ? 9 : 6);
    notes.push("PumpSwap pool " + best.pool.toBase58() + " (deepest of " + cands.length + " SOL/PUMP-quoted pool(s)); price = effective quote reserves / base");
  }

  const quoteSymbol = quoteSymbolOf(quoteMint);
  if (quoteSymbol === "OTHER") throw new Error("unsupported quote: " + quoteMint.toBase58());
  if (quoteSymbol === "PUMP") notes.push(await verifyPumpMint(conn));

  let q: UsdQuote;
  if (opts.quoteUsdOverride !== undefined || opts.secondOverride !== undefined) {
    const fetched = opts.quoteUsdOverride !== undefined && opts.secondOverride !== undefined ? null : await (quoteSymbol === "SOL" ? solUsd(conn) : pumpUsd(conn));
    q = {
      primary: opts.quoteUsdOverride ?? fetched!.primary, primarySrc: opts.quoteUsdOverride !== undefined ? "override quoteUsdOverride" : fetched!.primarySrc,
      second: opts.secondOverride ?? fetched!.second, secondSrc: opts.secondOverride !== undefined ? "override secondOverride" : fetched!.secondSrc,
    };
  } else q = await (quoteSymbol === "SOL" ? solUsd(conn) : pumpUsd(conn));

  const div = divergencePct(q.primary, q.second);
  notes.push(quoteSymbol + "/USD primary " + q.primary + " [" + q.primarySrc + "], second " + q.second + " [" + q.secondSrc + "], divergence " + div.toFixed(3) + "% (max " + maxDiv + "%)");
  if (!(div <= maxDiv)) throw new Error(quoteSymbol + "/USD sources diverge by " + div.toFixed(3) + "% (> " + maxDiv + "%): " + q.primary + " vs " + q.second);

  const priceUsd = priceQuote * q.primary;
  return {
    mint: mint.toBase58(), venue, quoteMint: quoteMint.toBase58(), quoteSymbol, priceQuote, quoteUsd: q.primary, quoteUsdSecond: q.second,
    divergencePct: div, priceUsd, priceE6: usdToE6(priceUsd), poolQuoteLiquidityUsd: quoteSideUi * q.primary, slot, notes,
  };
}

const decCache = new Map<string, number>();
async function decimalsOf(conn: Connection, m: PublicKey, fallback: number): Promise<number> {
  const k = m.toBase58(); if (decCache.has(k)) return decCache.get(k)!;
  try { const a = await conn.getAccountInfo(m, "confirmed"); if (a) { const d = mintDecimals(a.data); decCache.set(k, d); return d; } } catch { /* fallback */ }
  return fallback;
}
