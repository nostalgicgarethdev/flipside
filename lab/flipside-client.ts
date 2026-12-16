/**
 * Flipside protocol client — browser-safe (web3.js + spl-token + Buffer only; no node fs / env).
 *
 * Builds UNSIGNED instructions / transactions for the user's own wallet against the mainnet Percolator Lean core
 * (EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB) on the USDC DEX 6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn.
 * Nothing here signs with a user key or sends a transaction.
 *
 * DESIGN (mainnet, 2026-12-15): the adapter (BTJX), custom feed (GAtao), OracleAmm (D9P5), reward module (CH9W) and
 * both PropAMM matchers GVN3 / W8FG are CLOSED on mainnet. Only the core is live (immutable). So:
 *   - ORACLE: the market's oracleAuth is OUR keeper wallet; it signs the core's UpdateOracle directly. The core
 *     enforces the maxMoveBps clamp, 1 update per slot and price bounds itself. No adapter / feed program needed.
 *   - MATCHER: takers trade with a single signature through TradeWithMatcher against the LP portfolio, which is bound
 *     to a PropAMM ctx owned by a PropAMM matcher program. The only live PropAMM on mainnet is Crema's
 *     7kgJ3z25dW3kvWKb7eh97Z2YrGBcEzLxiBjNjZoqN5Ai (upgradeable by 26yGZp…, third-party). The matcher program id is a
 *     parameter (ProgramIds.matcher) so we can switch to our own deployed copy of the same PropAMM ELF later.
 * See verify/costs.md and README.md.
 */
import {
  Connection, PublicKey, Keypair, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { Buffer } from "buffer";
import {
  MARKET_SIZE, PORTFOLIO_SIZE, INS_RECEIPT_SIZE, PROP_CTX_SIZE,
  POS_SCALE, BPS_DEN, TRADE_MODE, SIDE, MIN_FIRST_INS_DEPOSIT, ADL_ONE,
} from "./lean/constants.js";
import {
  createMarket, initPortfolio, depositCollateral as depositCollateralIxCore, withdrawCollateral as withdrawCollateralIxCore, depositInsurance, withdrawInsurance,
  liquidate, clearDeadLeg, setPortfolioMatcher, propAmmInit, propAmmUpdate, updateOracle,
  type MarketParams, type PropAmmParams,
} from "./lean/instructions.js";
import {
  parseMarket, parsePortfolio, parseInsReceipt, openLegs, insWithdrawReadyAt, type Market, type Portfolio, type Leg,
} from "./lean/parsers.js";
import { discoverInsReceipts, discoverMarkets } from "./lean/discover.js";
import { tradeWithMatcherFresh, withLegRefresh, realizeFlatLegs } from "./lean/refresh.js";

// ─────────────────────────────────────────────── deployment constants (mainnet)
export const PROGRAMS = {
  percolator: new PublicKey("EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB"),
  /** Live third-party PropAMM matcher (Crema). Upgradeable by 26yGZp5fQuirVnbTA5xxKq8CPJaDDDxQxxKnt2bgbEii. */
  propAmm: new PublicKey("7kgJ3z25dW3kvWKb7eh97Z2YrGBcEzLxiBjNjZoqN5Ai"),
  /** CLOSED on mainnet (kept for reference / status checks only). */
  adapterClosed: new PublicKey("BTJX41YamU8Y74FCcUGMGbjxwamrc2artBUvViF9Tyoz"),
  feedClosed: new PublicKey("GAtaoDQ8xE3JabMgcJj79PMwQTZLWfp9eZbJ1sTzR2zX"),
  oracleAmmClosed: new PublicKey("D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7"),
  propAmmClosed: new PublicKey("GVN3LTDVGRstkxSYzg2Jw8YoguyvgHBTpewK8mEwBBtp"),
} as const;
export const DEX = new PublicKey("6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn");
export const DEX_VAULT = new PublicKey("6QpiiVPG5vZxuecBpfanwaJk5n3ppmfn4DHGx4ud8xoU");
export const FEE_VAULT = new PublicKey("2tsVGZWb8J3mZLHP9xHkcGoJyhy3Vu4fQVs7utQEGcu7");
export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const V = { dex: DEX, mint: USDC_MINT, vault: DEX_VAULT };
export const PORTFOLIO_SEED = "flipside-v1";
export const E6 = 1_000_000n;
export { MIN_FIRST_INS_DEPOSIT, parseMarket, parsePortfolio };
export type { Market, Portfolio, Leg };

export interface ProgramIds { percolator: PublicKey; matcher: PublicKey }
export const MAINNET_PROGRAMS: ProgramIds = { percolator: PROGRAMS.percolator, matcher: PROGRAMS.propAmm };
export const PROPAMM_ELF_SHA256 = "42612d618c5d43c64bb8b06d985de0295b4bd00fe455e9c2b396373334a8331e";
/** UI minimum margin per position (USDC). The program itself has no minimum. */
export const MIN_MARGIN_USDC_E6 = 5n * 1_000_000n;
export { PROP_CTX_SIZE };


// ─────────────────────────────────────────────── market risk parameters (10x memecoins)
/**
 * 10x memecoin defaults. Envelope enforced by CreateMarket (Program.lean:922-931):
 *   liqFeeBps <= mmBps,  k5MoveBps + liqAtP5 <= mmBps,  mmBps + maxMoveBps <= imBps,  maxMoveBps <= 1500,
 *   k5MoveBps = 5*m + ceil(12*m^2/1e4),  liqAtP5 = liqFee + ceil(liqFee*k5/1e4).
 * Chosen: im 1000 (10x max); maxMove 100 (1% per oracle update, so a 50% spot print needs >= ~40 cranked updates —
 * the price-band guard); liqFee 50; mm 600 (k5 = 106, liqAtP5 = 51 -> 157 <= 600; 600 + 100 = 700 <= 1000);
 * tradeFee 10 bps per side (credited to the market's insurance pool: rewardBps = 0, fundingCfg = 0);
 * maxStaleness 150 slots (~1 min) so a dead keeper halts new risk quickly;
 * maxOi 2e6 tokens per side (base E6; the core caps maxOi at 1e7 tokens = 1e13 base E6, Layout.lean MAX_OI) — at a $0.0001 coin that is ~$200 notional per side; set per market from LP size;
 * maxInsDrawBps 2500 bounds the share of I_m usable for cross-PnL fronting; maxFrontBps 0 disables fronting.
 */
export const MEMECOIN_10X_PARAMS = {
  imBps: 1000n, mmBps: 600n, liqFeeBps: 50n, tradeFeeBps: 10n, maxMoveBps: 100n, maxInsDrawBps: 2500n,
  maxOi: 2_000_000n * POS_SCALE, minMm: 0n, exitWindow: 50n, maxStaleness: 150n, maxFrontBps: 0n,
} as const;

export function checkEnvelope(p: { imBps: bigint; mmBps: bigint; liqFeeBps: bigint; maxMoveBps: bigint }) {
  const m = p.maxMoveBps;
  const k5MoveBps = 5n * m + (m * m * 12n + 9999n) / 10000n;
  const liqAtP5 = p.liqFeeBps + (p.liqFeeBps * k5MoveBps + 9999n) / 10000n;
  const reasons: string[] = [];
  if (!(p.mmBps > 0n && p.mmBps < p.imBps && p.imBps <= BPS_DEN)) reasons.push("need 0 < mmBps < imBps <= 10000");
  if (!(p.liqFeeBps <= p.mmBps && m <= 1500n)) reasons.push("need liqFeeBps <= mmBps and maxMoveBps <= 1500");
  if (!(k5MoveBps + liqAtP5 <= p.mmBps)) reasons.push("k5MoveBps + liqAtP5 > mmBps");
  if (!(p.mmBps + m <= p.imBps)) reasons.push("mmBps + maxMoveBps > imBps");
  return { ok: reasons.length === 0, k5MoveBps, liqAtP5, reasons };
}

// ─────────────────────────────────────────────── small helpers
export interface BuiltTx {
  label: string;
  tx: Transaction;
  /** Fresh keypairs that must ALSO sign this tx (new accounts). Never a user key. */
  signers: Keypair[];
  /** Other public keys that must sign this tx besides the fee payer (e.g. the keeper as feed authority). */
  extraRequiredSigners: PublicKey[];
}
async function txOf(conn: Connection, payer: PublicKey, label: string, ixs: TransactionInstruction[], signers: Keypair[] = [], extraRequiredSigners: PublicKey[] = []): Promise<BuiltTx> {
  const tx = new Transaction();
  tx.add(...ixs);
  tx.feePayer = payer;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return { label, tx, signers, extraRequiredSigners: extraRequiredSigners.filter((k) => !k.equals(payer)) };
}
async function createAcctIx(conn: Connection, payer: PublicKey, kp: Keypair, space: number, owner: PublicKey) {
  return SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: kp.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(space), space, programId: owner });
}
export const usdcAta = (owner: PublicKey) => getAssociatedTokenAddressSync(USDC_MINT, owner);
const cu = (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units });
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// ═══════════════════════════════════════════════ MARKET CREATION
export interface CreateMarketOptions {
  programs?: ProgramIds;
  params?: Partial<MarketParams>;
}
export interface MarketBundle {
  transactions: BuiltTx[];
  market: Keypair;
  /** = keeperPubkey: the keeper wallet signs core UpdateOracle directly. */
  oracleAuth: PublicKey;
  params: MarketParams;
}

/**
 * Create a memecoin market (permissionless CreateMarket on the USDC DEX, createFee 0) in ONE transaction:
 *   create Market acct (fresh keypair co-signs) + CreateMarket(oracleAuth = keeperPubkey, initPrice).
 * The keeper wallet is the oracle authority; it later signs UpdateOracle on the core directly (buildOracleUpdate).
 */
export async function createMarketBundle(
  conn: Connection, creator: PublicKey, keeperPubkey: PublicKey, coinMint: PublicKey, initPriceE6: bigint,
  opts: CreateMarketOptions = {},
): Promise<MarketBundle> {
  void coinMint; // recorded off-chain by the registry; the core Market has no base-mint field (oracle decides the price)
  const P = opts.programs ?? MAINNET_PROGRAMS;
  const params: MarketParams = { ...MEMECOIN_10X_PARAMS, initPrice: initPriceE6, ...(opts.params ?? {}) } as MarketParams;
  const env = checkEnvelope(params);
  if (!env.ok) throw new Error("createMarketBundle: params fail the on-chain envelope: " + env.reasons.join("; "));
  if (initPriceE6 <= 0n) throw new Error("createMarketBundle: initPriceE6 must be > 0");
  const market = Keypair.generate();
  const tx = await txOf(conn, creator, "CreateMarket", [
    await createAcctIx(conn, creator, market, MARKET_SIZE, P.percolator),
    createMarket(P.percolator, {
      dex: DEX, market: market.publicKey, mint: USDC_MINT, oracleAuth: keeperPubkey, creator,
      creatorToken: usdcAta(creator), feeVault: FEE_VAULT, params,
    }),
  ], [market]);
  return { transactions: [tx], market, oracleAuth: keeperPubkey, params };
}

// ═══════════════════════════════════════════════ LP
export interface LpBundleOptions {
  programs?: ProgramIds;
  seedDepositUsdcE6: bigint;
  amm?: Partial<PropAmmParams>;
  /** Per-fill cap (base E6). Default maxOi / 4 of the market. */
  maxFillQty?: bigint;
}
export interface LpBundle { transactions: BuiltTx[]; ctx: Keypair; lpPortfolio: Keypair }

/**
 * Market-maker LP setup for one market (one tx): PropAMM ctx (owner = lpOwner, allowlist = [marketId]) owned by the
 * matcher program, an LP portfolio owned by lpOwner, SetPortfolioMatcher binding, and the seed collateral deposit.
 * The PropAMM ctx has ONE owner (lpOwner): it is not a pooled vault. Pooled LP exposure open to anyone is the
 * market's share-based insurance pool (depositInsuranceBundle).
 * Default quote: half-spread 30 bps, impact 10 bps per 1.0 base unit.
 */
export async function initLpBundle(conn: Connection, lpOwner: PublicKey, market: PublicKey, opts: LpBundleOptions): Promise<LpBundle> {
  const P = opts.programs ?? MAINNET_PROGRAMS;
  const m = parseMarket(Buffer.from((await conn.getAccountInfo(market, "confirmed"))!.data));
  const ctx = Keypair.generate(), lp = Keypair.generate();
  const maxFill = opts.maxFillQty ?? (m.maxOi / 4n > 0n ? m.maxOi / 4n : 1n);
  const amm: PropAmmParams = { halfSpreadBps: 30n, impactBps: 10n, maxFillQty: maxFill, paused: false, ...(opts.amm ?? {}) };
  const ixs: TransactionInstruction[] = [
    await createAcctIx(conn, lpOwner, ctx, PROP_CTX_SIZE, P.matcher),
    propAmmInit(P.matcher, { ctx: ctx.publicKey, owner: lpOwner, allowedMarketIds: [m.marketId], ...amm }),
    await createAcctIx(conn, lpOwner, lp, PORTFOLIO_SIZE, P.percolator),
    initPortfolio(P.percolator, { dex: DEX, portfolio: lp.publicKey, owner: lpOwner }),
    setPortfolioMatcher(P.percolator, { portfolio: lp.publicKey, owner: lpOwner, matcherCtx: ctx.publicKey }),
    createAssociatedTokenAccountIdempotentInstruction(lpOwner, usdcAta(lpOwner), lpOwner, USDC_MINT),
  ];
  if (opts.seedDepositUsdcE6 > 0n) ixs.push(depositCollateralIxCore(P.percolator, V, { portfolio: lp.publicKey, depositor: lpOwner, sourceToken: usdcAta(lpOwner), amount: opts.seedDepositUsdcE6 }));
  return { transactions: [await txOf(conn, lpOwner, "init PropAMM LP", ixs, [ctx, lp])], ctx, lpPortfolio: lp };
}

/** LP owner updates spread / impact / fill cap / paused on its PropAMM ctx (all fields overwritten). */
export async function updateLpQuote(conn: Connection, lpOwner: PublicKey, ctx: PublicKey, amm: PropAmmParams, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  return txOf(conn, lpOwner, "updateLpQuote", [propAmmUpdate(programs.matcher, { ctx, owner: lpOwner, ...amm })]);
}
/** LP withdraws collateral from its LP portfolio (owner signs). */
export async function withdrawLpCollateral(conn: Connection, lpOwner: PublicKey, lpPortfolio: PublicKey, amountUsdcE6: bigint, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const realize = await realizeFlatLegs(conn, lpPortfolio, { percolator: programs.percolator }).catch(() => []);
  const { instructions } = await withLegRefresh(conn, [withdrawCollateralIxCore(programs.percolator, V, { portfolio: lpPortfolio, owner: lpOwner, destToken: usdcAta(lpOwner), amount: amountUsdcE6 })], { percolator: programs.percolator, matcher: programs.matcher });
  return txOf(conn, lpOwner, "withdrawLpCollateral", [cu(400_000), createAssociatedTokenAccountIdempotentInstruction(lpOwner, usdcAta(lpOwner), lpOwner, USDC_MINT), ...realize, ...instructions]);
}
/** LP tops up its LP portfolio. */
export async function depositLpCollateral(conn: Connection, lpOwner: PublicKey, lpPortfolio: PublicKey, amountUsdcE6: bigint, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  return txOf(conn, lpOwner, "depositLpCollateral", [createAssociatedTokenAccountIdempotentInstruction(lpOwner, usdcAta(lpOwner), lpOwner, USDC_MINT),
    depositCollateralIxCore(programs.percolator, V, { portfolio: lpPortfolio, depositor: lpOwner, sourceToken: usdcAta(lpOwner), amount: amountUsdcE6 })]);
}

export async function findInsReceipt(conn: Connection, market: PublicKey, owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<PublicKey | null> {
  const rows = await discoverInsReceipts(conn, programs.percolator, { market, owner });
  return rows[0]?.address ?? null;
}

/** Share-pool insurance deposit (anyone). Creates the LP's InsReceipt on first deposit (fresh keypair co-signs). */
export async function depositInsuranceBundle(
  conn: Connection, lp: PublicKey, market: PublicKey, amountUsdcE6: bigint, receipt?: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS,
): Promise<{ tx: BuiltTx; receipt: PublicKey; receiptKeypair: Keypair | null }> {
  if (amountUsdcE6 <= 0n) throw new Error("depositInsurance: amount must be > 0");
  const ixs: TransactionInstruction[] = [createAssociatedTokenAccountIdempotentInstruction(lp, usdcAta(lp), lp, USDC_MINT)];
  let kp: Keypair | null = null; let rcpt: PublicKey | undefined = receipt;
  if (!rcpt) rcpt = (await findInsReceipt(conn, market, lp, programs)) ?? undefined;
  if (!rcpt) {
    kp = Keypair.generate(); rcpt = kp.publicKey;
    ixs.push(await createAcctIx(conn, lp, kp, INS_RECEIPT_SIZE, programs.percolator));
  }
  ixs.push(depositInsurance(programs.percolator, V, { market, receipt: rcpt, lp, sourceToken: usdcAta(lp), amount: amountUsdcE6 }));
  return { tx: await txOf(conn, lp, "DepositInsurance", ixs, kp ? [kp] : []), receipt: rcpt, receiptKeypair: kp };
}

export async function withdrawInsuranceBundle(
  conn: Connection, lp: PublicKey, market: PublicKey, receipt: PublicKey, burnShares: bigint, programs: ProgramIds = MAINNET_PROGRAMS,
): Promise<BuiltTx> {
  return txOf(conn, lp, "WithdrawInsurance", [
    createAssociatedTokenAccountIdempotentInstruction(lp, usdcAta(lp), lp, USDC_MINT),
    withdrawInsurance(programs.percolator, V, { market, receipt, lp, destToken: usdcAta(lp), burnShares }),
  ]);
}

/** Pure share math mirroring handleDepositInsurance / handleWithdrawInsurance. */
export function insuranceSharesForDeposit(amount: bigint, insurance: bigint, totalShares: bigint, insFronted = 0n): { minted: bigint; deadShares: bigint } {
  if (totalShares === 0n) {
    if (amount < MIN_FIRST_INS_DEPOSIT) throw new Error("first insurance deposit must be >= MIN_FIRST_INS_DEPOSIT (1 USDC)");
    return { minted: amount, deadShares: insurance > 0n ? insurance : 0n };
  }
  const nav = insurance + insFronted;
  if (nav === 0n) throw new Error("pool wiped out");
  return { minted: (amount * totalShares) / nav, deadShares: 0n };
}
export const insuranceWithdrawPayout = (burnShares: bigint, insurance: bigint, totalShares: bigint) =>
  totalShares === 0n ? 0n : (burnShares * insurance) / totalShares;

/** OI cap check: each side's OI after the trade must be <= maxOi (Program.lean:1493-1496). */
export function oiCapOk(oiSide: bigint, addQty: bigint, maxOi: bigint) {
  const after = oiSide + addQty;
  return { ok: after <= maxOi, after, headroom: maxOi > oiSide ? maxOi - oiSide : 0n };
}

export interface MarketState {
  address: PublicKey; marketId: bigint; status: string; markPrice: bigint; lastOracleSlot: bigint; slot: number;
  oracleAgeSlots: number; stale: boolean;
  insurance: bigint; totalInsShares: bigint; insFronted: bigint;
  oiLong: bigint; oiShort: bigint; maxOi: bigint; oiLongNotionalE6: bigint; oiShortNotionalE6: bigint;
  tradeFeeBps: bigint; rewardBps: bigint; rewardAccrued: bigint; realizedPool: bigint;
  imBps: bigint; mmBps: bigint; liqFeeBps: bigint; maxMoveBps: bigint; maxStaleness: bigint;
  oracleAuth: PublicKey; marketAdmin: PublicKey | null; raw: Market;
}
export async function readMarket(conn: Connection, market: PublicKey): Promise<MarketState> {
  const [info, slot] = await Promise.all([conn.getAccountInfo(market, "confirmed"), conn.getSlot("confirmed")]);
  if (!info) throw new Error("market not found");
  const m = parseMarket(Buffer.from(info.data));
  const age = slot - Number(m.lastOracleSlot);
  return {
    address: market, marketId: m.marketId, status: m.statusName, markPrice: m.markPrice, lastOracleSlot: m.lastOracleSlot, slot,
    oracleAgeSlots: age, stale: BigInt(age) > m.maxStaleness,
    insurance: m.insurance, totalInsShares: m.totalInsShares, insFronted: m.insFronted,
    oiLong: m.oiLong, oiShort: m.oiShort, maxOi: m.maxOi,
    oiLongNotionalE6: ceilDiv(m.oiLong * m.markPrice, POS_SCALE), oiShortNotionalE6: ceilDiv(m.oiShort * m.markPrice, POS_SCALE),
    tradeFeeBps: m.tradeFeeBps, rewardBps: m.rewardBps, rewardAccrued: m.rewardAccrued, realizedPool: m.realizedPool,
    imBps: m.imBps, mmBps: m.mmBps, liqFeeBps: m.liqFeeBps, maxMoveBps: m.maxMoveBps, maxStaleness: m.maxStaleness,
    oracleAuth: m.oracleAuth, marketAdmin: m.marketAdmin, raw: m,
  };
}
export async function listMarkets(conn: Connection, programs: ProgramIds = MAINNET_PROGRAMS) {
  return (await discoverMarkets(conn, programs.percolator, { dex: DEX })).map((r) => ({ address: r.address, ...r.data }));
}
export async function readInsuranceShares(conn: Connection, market: PublicKey, owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS) {
  const rcpt = await findInsReceipt(conn, market, owner, programs);
  const m = parseMarket(Buffer.from((await conn.getAccountInfo(market, "confirmed"))!.data));
  if (!rcpt) return { receipt: null, shares: 0n, valueE6: 0n, totalShares: m.totalInsShares, insurance: m.insurance, withdrawReady: null };
  const r = parseInsReceipt(Buffer.from((await conn.getAccountInfo(rcpt, "confirmed"))!.data));
  const slot = await conn.getSlot("confirmed");
  return { receipt: rcpt, shares: r.shares, valueE6: insuranceWithdrawPayout(r.shares, m.insurance, m.totalInsShares), totalShares: m.totalInsShares, insurance: m.insurance, withdrawReady: insWithdrawReadyAt(r, slot) };
}

// ═══════════════════════════════════════════════ TRADER
export async function portfolioAddress(owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<PublicKey> {
  return PublicKey.createWithSeed(owner, PORTFOLIO_SEED, programs.percolator);
}
async function portfolioExists(conn: Connection, pfl: PublicKey, programs: ProgramIds) {
  const i = await conn.getAccountInfo(pfl, "confirmed");
  return !!i && i.owner.equals(programs.percolator) && i.data.readUInt32LE(0) !== 0;
}
/** Instructions that create the owner's "flipside-v1" portfolio if missing (owner signs). */
export async function ensurePortfolioIxs(conn: Connection, owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<TransactionInstruction[]> {
  const pfl = await portfolioAddress(owner, programs);
  if (await portfolioExists(conn, pfl, programs)) return [];
  return [
    SystemProgram.createAccountWithSeed({ fromPubkey: owner, basePubkey: owner, seed: PORTFOLIO_SEED, newAccountPubkey: pfl, lamports: await conn.getMinimumBalanceForRentExemption(PORTFOLIO_SIZE), space: PORTFOLIO_SIZE, programId: programs.percolator }),
    initPortfolio(programs.percolator, { dex: DEX, portfolio: pfl, owner }),
  ];
}
export async function ensurePortfolio(conn: Connection, owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  return txOf(conn, owner, "ensurePortfolio", await ensurePortfolioIxs(conn, owner, programs));
}
export async function depositCollateral(conn: Connection, owner: PublicKey, amountUsdcE6: bigint, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const pfl = await portfolioAddress(owner, programs);
  return txOf(conn, owner, "depositCollateral", [
    ...await ensurePortfolioIxs(conn, owner, programs),
    createAssociatedTokenAccountIdempotentInstruction(owner, usdcAta(owner), owner, USDC_MINT),
    depositCollateralIx(pfl, owner, amountUsdcE6, programs),
  ]);
}
export const depositCollateralIx = (portfolio: PublicKey, depositor: PublicKey, amount: bigint, programs: ProgramIds = MAINNET_PROGRAMS) =>
  depositCollateralIxCore(programs.percolator, V, { portfolio, depositor, sourceToken: usdcAta(depositor), amount });

async function loadPortfolio(conn: Connection, pfl: PublicKey, programs: ProgramIds): Promise<Portfolio | null> {
  const i = await conn.getAccountInfo(pfl, "confirmed");
  return i && i.owner.equals(programs.percolator) && i.data.readUInt32LE(0) !== 0 ? parsePortfolio(Buffer.from(i.data)) : null;
}
export async function withdrawCollateral(conn: Connection, owner: PublicKey, amountUsdcE6: bigint, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const pfl = await portfolioAddress(owner, programs);
  const realize = await realizeFlatLegs(conn, pfl, { percolator: programs.percolator }).catch(() => []);
  const { instructions } = await withLegRefresh(conn, [withdrawCollateralIxCore(programs.percolator, V, { portfolio: pfl, owner, destToken: usdcAta(owner), amount: amountUsdcE6 })], { percolator: programs.percolator, matcher: programs.matcher });
  return txOf(conn, owner, "withdrawCollateral", [cu(400_000), createAssociatedTokenAccountIdempotentInstruction(owner, usdcAta(owner), owner, USDC_MINT), ...realize, ...instructions]);
}

export type Side = "long" | "short";
/** qty (base E6) = collateral × leverage / price. leverageX100: 1000 = 10x. */
export function qtyFor(collateralE6: bigint, leverageX100: bigint, priceE6: bigint): bigint {
  if (priceE6 <= 0n) return 0n;
  return (collateralE6 * leverageX100 * E6) / (100n * priceE6);
}

export interface TradeTarget { market: PublicKey; lpPortfolio: PublicKey; matcherCtx: PublicKey }
export interface OpenArgs extends TradeTarget {
  side: Side; qty: bigint; limitPrice: bigint;
  /** Optional extra USDC to deposit into the trader's portfolio in the same tx. */
  depositUsdcE6?: bigint;
}
async function matcherLeg(conn: Connection, owner: PublicKey, t: TradeTarget, leg: { mode: number; takerIsLong: boolean; maxQty: bigint; limitPrice: bigint }, programs: ProgramIds) {
  const pfl = await portfolioAddress(owner, programs);
  return tradeWithMatcherFresh(conn, programs.percolator, {
    dex: DEX, takerPortfolio: pfl, taker: owner, lpPortfolio: t.lpPortfolio, matcherProgram: programs.matcher, matcherCtx: t.matcherCtx,
    legs: [{ market: t.market, ...leg }],
  });
}
/** Open (or add to) a long/short against the market's OracleAmm LP. Signed by the trader only. */
export async function open(conn: Connection, owner: PublicKey, a: OpenArgs, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const pfl = await portfolioAddress(owner, programs);
  const ixs: TransactionInstruction[] = [cu(1_000_000), ...await ensurePortfolioIxs(conn, owner, programs)];
  if (a.depositUsdcE6 && a.depositUsdcE6 > 0n) ixs.push(createAssociatedTokenAccountIdempotentInstruction(owner, usdcAta(owner), owner, USDC_MINT),
    depositCollateralIx(pfl, owner, a.depositUsdcE6, programs));
  ixs.push(...await matcherLeg(conn, owner, a, { mode: TRADE_MODE.NETTED, takerIsLong: a.side === "long", maxQty: a.qty, limitPrice: a.limitPrice }, programs));
  return txOf(conn, owner, "open " + a.side, ixs);
}
/** Close (reduce) qty of the owner's position. `side` = the side currently held. Realizes flat-leg PnL first. */
export async function close(conn: Connection, owner: PublicKey, a: TradeTarget & { side: Side; qty: bigint; limitPrice: bigint }, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const pfl = await portfolioAddress(owner, programs);
  const realize = await realizeFlatLegs(conn, pfl, { percolator: programs.percolator }).catch(() => []);
  // NETTED (mode 4), taker on the opposite side: reduces the held leg and, unlike mode 1 CLOSE, also works when the LP
  // portfolio is flat or on the same side (e.g. longs and shorts netted out on the LP) — mode 1 then fails legNotFound (125).
  const leg = await matcherLeg(conn, owner, a, { mode: TRADE_MODE.NETTED, takerIsLong: a.side === "short", maxQty: a.qty, limitPrice: a.limitPrice }, programs);
  return txOf(conn, owner, "close " + a.side, [cu(1_000_000), ...realize, ...leg]);
}
/** Realize PnL left on flat legs (pays posPnl into capital). */
export async function realize(conn: Connection, owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const pfl = await portfolioAddress(owner, programs);
  return txOf(conn, owner, "realize", await realizeFlatLegs(conn, pfl, { percolator: programs.percolator }));
}
/** Permissionless liquidation (mode 0). The liquidation fee goes to liquidatorUsdc (defaults to the caller's USDC ATA). */
export async function liquidatePosition(conn: Connection, liquidator: PublicKey, market: PublicKey, victimPortfolio: PublicKey, liquidatorUsdc: PublicKey = usdcAta(liquidator), programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  const ix = liquidate(programs.percolator, V, { market, portfolio: victimPortfolio, liquidatorToken: liquidatorUsdc, mode: 0, reqQty: 0n });
  const { instructions } = await withLegRefresh(conn, [ix], { percolator: programs.percolator, matcher: programs.matcher });
  return txOf(conn, liquidator, "liquidate", [cu(400_000), createAssociatedTokenAccountIdempotentInstruction(liquidator, liquidatorUsdc, liquidator, USDC_MINT), ...instructions]);
}
export { liquidatePosition as liquidate };
/**
 * Permissionless ClearDeadLeg on a portfolio leg whose side has OI 0 (e.g. the LP's counter-leg left behind after a
 * liquidation drove that side's OI to zero and ADL-ed it). Needed before the market counts as EMPTY again, which is
 * what lets insurance LPs withdraw without the OI cooldown / ADL conditions.
 */
export async function clearDeadLegTx(conn: Connection, payer: PublicKey, market: PublicKey, portfolio: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  return txOf(conn, payer, "clearDeadLeg", [clearDeadLeg(programs.percolator, { dex: DEX, market, portfolio })]);
}

export interface PositionView {
  market: PublicKey; marketId: bigint; side: Side; qty: bigint; entryPrice: bigint | null; markPrice: bigint;
  unrealizedPnl: bigint; notionalE6: bigint; lockedMm: bigint; liquidationPrice: bigint | null; leverageX100: bigint | null;
}
export interface PositionsView { portfolio: PublicKey | null; capital: bigint; totalLockedMm: bigint; equity: bigint; positions: PositionView[]; flatPendingPnl: bigint }

/** Unsettled PnL of a leg from K indices (floor gains, ceil losses). */
export function pendingPnl(m: Pick<Market, "kLong" | "kShort">, leg: Pick<Leg, "side" | "rawBasis" | "entryK">): bigint {
  const k = leg.side === SIDE.LONG ? m.kLong : m.kShort;
  if (k >= leg.entryK) return (leg.rawBasis * (k - leg.entryK)) / POS_SCALE;
  return -ceilDiv(leg.rawBasis * (leg.entryK - k), POS_SCALE);
}
export const legQty = (m: Pick<Market, "adlLong" | "adlShort">, rawBasis: bigint, side: number) => (rawBasis * (side === SIDE.LONG ? m.adlLong : m.adlShort)) / ADL_ONE;

export async function readPositions(conn: Connection, owner: PublicKey, programs: ProgramIds = MAINNET_PROGRAMS): Promise<PositionsView> {
  const pflAddr = await portfolioAddress(owner, programs);
  const p = await loadPortfolio(conn, pflAddr, programs);
  if (!p) return { portfolio: null, capital: 0n, totalLockedMm: 0n, equity: 0n, positions: [], flatPendingPnl: 0n };
  const legs = p.legs;
  const mk = legs.length ? await conn.getMultipleAccountsInfo(legs.map((l) => l.market), "confirmed") : [];
  const positions: PositionView[] = []; let flatPending = 0n; let equity = p.capital + p.totalLockedMm;
  legs.forEach((l, i) => {
    if (!mk[i]) return;
    const m = parseMarket(Buffer.from(mk[i]!.data));
    const pend = pendingPnl(m, l);
    if (l.side === SIDE.FLAT) { flatPending += l.posPnl; equity += l.posPnl; return; }
    const qty = legQty(m, l.rawBasis, l.side);
    const pnlNow = pend + l.posPnl; equity += pnlNow;
    const isLong = l.side === SIDE.LONG;
    const backing = p.capital + l.lockedMm; // free capital is shared across legs (exact for a single-leg portfolio)
    const d = qty > 0n ? (pnlNow * POS_SCALE) / qty : 0n;
    const notional = ceilDiv(qty * m.markPrice, POS_SCALE);
    positions.push({
      market: l.market, marketId: l.marketId, side: isLong ? "long" : "short", qty, markPrice: m.markPrice,
      entryPrice: qty > 0n ? (isLong ? m.markPrice - d : m.markPrice + d) : null, unrealizedPnl: pnlNow,
      notionalE6: notional, lockedMm: l.lockedMm,
      liquidationPrice: liqPriceFromEquity({ equity: backing + pnlNow, qty, mark: m.markPrice, isLong, mmBps: m.mmBps, minMm: m.minMm }),
      leverageX100: backing + pnlNow > 0n ? (notional * 100n) / (backing + pnlNow) : null,
    });
  });
  void openLegs;
  return { portfolio: pflAddr, capital: p.capital, totalLockedMm: p.totalLockedMm, equity, positions, flatPendingPnl: flatPending };
}

// ─────────────────────────────────────────────── margin / pnl math
export const marginReq = (qty: bigint, price: bigint, bps: bigint) => qty === 0n ? 0n : ceilDiv(ceilDiv(qty * price, POS_SCALE) * bps, BPS_DEN);
export const marginWithFloor = (qty: bigint, price: bigint, bps: bigint, floor: bigint) => { const r = marginReq(qty, price, bps); return r < floor ? floor : r; };
/** PnL (E6 USDC) of a position: long gains when mark > entry, short gains when mark < entry. */
export function pnl(side: Side, qty: bigint, entryE6: bigint, markE6: bigint): bigint {
  const d = side === "long" ? markE6 - entryE6 : entryE6 - markE6;
  return d >= 0n ? (qty * d) / POS_SCALE : -ceilDiv(qty * -d, POS_SCALE);
}

/**
 * Liquidation price given equity backing the leg at `mark`. handleLiquidate: liquidatable when eq < legMm.
 *   long: P_liq = (qE − C) / (q (1 − mm))      short: P_liq = (C + qE) / (q (1 + mm))
 * Exact on the integer grid. Long: highest price at which it IS liquidatable; short: lowest.
 */
export function liqPriceFromEquity(a: { equity: bigint; qty: bigint; mark: bigint; isLong: boolean; mmBps: bigint; minMm?: bigint }): bigint | null {
  const { equity: eq, qty: q, mark: M, isLong } = a;
  if (q <= 0n) return null;
  const minMm = a.minMm ?? 0n;
  const eqAt = (P: bigint) => isLong
    ? eq + (P >= M ? (q * (P - M)) / POS_SCALE : -ceilDiv(q * (M - P), POS_SCALE))
    : eq - (P >= M ? ceilDiv(q * (P - M), POS_SCALE) : -((q * (M - P)) / POS_SCALE));
  const liq = (P: bigint) => P > 0n && eqAt(P) < marginWithFloor(q, P, a.mmBps, minMm);
  const mm = Number(a.mmBps) / 1e4, qq = Number(q) / 1e6, m = Number(M), e = Number(eq);
  const guess = isLong ? (qq * m - e) / (qq * (1 - mm)) : (e + qq * m) / (qq * (1 + mm));
  if (!Number.isFinite(guess)) return null;
  if (isLong && guess <= 0) return null;
  let P = BigInt(Math.max(1, Math.round(guess)));
  if (isLong) { while (!liq(P) && P > 1n) P -= 1n; while (liq(P + 1n)) P += 1n; }
  else { while (!liq(P)) P += 1n; while (P > 1n && liq(P - 1n)) P -= 1n; }
  return P;
}
/**
 * liquidationPrice(entry, leverage, side, params). leverage is a multiple (10 = 10x).
 * Fees/spread are ignored unless feeBps/spreadBps are given (they reduce the backing equity).
 */
export function liquidationPrice(entryE6: bigint, leverage: number, side: Side, params: { mmBps: bigint; minMm?: bigint; feeBps?: bigint; spreadBps?: bigint; collateralE6?: bigint }): bigint | null {
  if (!(leverage > 0)) return null;
  const levX100 = BigInt(Math.round(leverage * 100));
  const C0 = params.collateralE6 ?? 100n * E6;
  const qty = qtyFor(C0, levX100, entryE6);
  const notional = ceilDiv(qty * entryE6, POS_SCALE);
  const costs = ((params.feeBps ?? 0n) + (params.spreadBps ?? 0n)) * notional / BPS_DEN;
  return liqPriceFromEquity({ equity: C0 - costs, qty, mark: entryE6, isLong: side === "long", mmBps: params.mmBps, minMm: params.minMm });
}

// ═══════════════════════════════════════════════ KEEPER
/**
 * Core UpdateOracle signed by the market's oracleAuth (= keeper wallet). The core clamps the move to maxMoveBps
 * (half on consecutive slots), allows one update per slot, and rejects price 0.
 */
export function buildOracleUpdate(market: PublicKey, keeper: PublicKey, priceE6: bigint, programs: ProgramIds = MAINNET_PROGRAMS) {
  return updateOracle(programs.percolator, { market, oracleAuth: keeper, price: priceE6, fundingSign: 0, fundingE6: 0n });
}
export async function oracleUpdateTx(conn: Connection, keeper: PublicKey, market: PublicKey, priceE6: bigint, programs: ProgramIds = MAINNET_PROGRAMS): Promise<BuiltTx> {
  return txOf(conn, keeper, "keeper UpdateOracle", [buildOracleUpdate(market, keeper, priceE6, programs)]);
}
/**
 * Keeper step toward a target price: clamps the requested move to the core's per-update band so the tx never fails
 * with oracleClamp. consecutive = true when the previous update landed in the immediately preceding slot (core halves
 * the band then). Returns the price to push (== current when already at target).
 */
export function keeperStepPrice(currentE6: bigint, targetE6: bigint, maxMoveBps: bigint, consecutive = false): bigint {
  const band = consecutive && maxMoveBps > 1n ? maxMoveBps >> 1n : maxMoveBps;
  const maxDiff = (currentE6 * band) / BPS_DEN;
  if (targetE6 > currentE6) return targetE6 - currentE6 > maxDiff ? currentE6 + maxDiff : targetE6;
  return currentE6 - targetE6 > maxDiff ? currentE6 - maxDiff : targetE6;
}

// ---- pump.fun / PumpSwap price reads (read-only)
export const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMPSWAP_PROGRAM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
export const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
export const PYTH_SOL_USD = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
const PYTH_SOL_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const bondingCurvePda = (mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM)[0];

export function parsePythSolUsd(info: { owner: PublicKey; data: Uint8Array } | null, nowS = Math.floor(Date.now() / 1000)) {
  if (!info || info.owner.toBase58() !== PYTH_RECEIVER) return null;
  const d = Buffer.from(info.data);
  if (d.length < 134 || d.subarray(41, 73).toString("hex") !== PYTH_SOL_FEED_ID) return null;
  const price = d.readBigInt64LE(73), expo = d.readInt32LE(89), pub = Number(d.readBigInt64LE(93));
  if (price <= 0n) return null;
  const s = expo + 6;
  const priceE6 = s >= 0 ? price * 10n ** BigInt(s) : price / 10n ** BigInt(-s);
  return { priceE6, publishTime: pub, ageS: nowS - pub };
}
async function coinbaseSol(): Promise<bigint> {
  const r = await fetch("https://api.exchange.coinbase.com/products/SOL-USD/ticker", { headers: { "user-agent": "flipside-keeper" } });
  if (!r.ok) throw new Error("coinbase " + r.status);
  const j: any = await r.json();
  return BigInt(Math.round(Number(j.price) * 1e6));
}
export async function solUsdE6(conn: Connection, maxAgeS = 120): Promise<{ priceE6: bigint; source: "pyth" | "coinbase" }> {
  try {
    const p = parsePythSolUsd(await conn.getAccountInfo(PYTH_SOL_USD, "confirmed"));
    if (p && p.ageS <= maxAgeS) return { priceE6: p.priceE6, source: "pyth" };
  } catch { /* fall through */ }
  return { priceE6: await coinbaseSol(), source: "coinbase" };
}
const tokenAmount = (d: Uint8Array) => Buffer.from(d).readBigUInt64LE(64);

export interface PumpPrice {
  mint: PublicKey; priceUsdE6: bigint; priceSolE6: bigint; solUsdE6: bigint; solSource: "pyth" | "coinbase";
  venue: "bonding-curve" | "pumpswap"; pool?: PublicKey; complete: boolean; slot: number;
}
/**
 * USD price (E6) of a pump.fun coin. On the bonding curve: virtual SOL / virtual token reserves. After graduation
 * (curve `complete`, or curve closed): the coin's PumpSwap pool vault balances. Pools can be inverted (SOL as base).
 */
export async function fetchPumpPriceUsd(conn: Connection, mint: PublicKey, opts: { pool?: PublicKey } = {}): Promise<PumpPrice> {
  const slot = await conn.getSlot("confirmed");
  const [curve, mintInfo, sol] = await Promise.all([conn.getAccountInfo(bondingCurvePda(mint), "confirmed"), conn.getAccountInfo(mint, "confirmed"), solUsdE6(conn)]);
  const dec = mintInfo ? mintInfo.data[44] : 6;
  let priceSolE6 = 0n; let venue: PumpPrice["venue"] = "bonding-curve"; let complete = false; let pool: PublicKey | undefined;
  if (curve && curve.owner.equals(PUMP_PROGRAM) && curve.data.length >= 49) {
    const b = Buffer.from(curve.data);
    const vTok = b.readBigUInt64LE(8), vSol = b.readBigUInt64LE(16);
    complete = b[48] === 1;
    if (!complete && vTok > 0n) priceSolE6 = (vSol * 10n ** BigInt(dec) * E6) / (vTok * 1_000_000_000n);
  } else complete = true;
  if (priceSolE6 === 0n) {
    venue = "pumpswap";
    pool = opts.pool ?? (await findPumpSwapPool(conn, mint)) ?? undefined;
    if (!pool) throw new Error("no PumpSwap pool found for " + mint.toBase58());
    priceSolE6 = await pumpSwapPriceSolE6(conn, pool, mint, dec);
  }
  return { mint, priceSolE6, priceUsdE6: (priceSolE6 * sol.priceE6) / E6, solUsdE6: sol.priceE6, solSource: sol.source, venue, pool, complete, slot };
}
export async function pumpSwapPriceSolE6(conn: Connection, pool: PublicKey, mint: PublicKey, dec = 6): Promise<bigint> {
  const pi = await conn.getAccountInfo(pool, "confirmed");
  if (!pi || !pi.owner.equals(PUMPSWAP_PROGRAM)) throw new Error("pool not owned by PumpSwap");
  const d = Buffer.from(pi.data);
  const baseMint = new PublicKey(d.subarray(43, 75)), quoteMint = new PublicKey(d.subarray(75, 107));
  const baseVault = new PublicKey(d.subarray(139, 171)), quoteVault = new PublicKey(d.subarray(171, 203));
  const [bv, qv] = await conn.getMultipleAccountsInfo([baseVault, quoteVault], "confirmed");
  if (!bv || !qv) throw new Error("pool vaults missing");
  const bAmt = tokenAmount(bv.data), qAmt = tokenAmount(qv.data);
  let coinAmt: bigint, solAmt: bigint;
  if (baseMint.equals(mint) && quoteMint.equals(WSOL)) { coinAmt = bAmt; solAmt = qAmt; }
  else if (quoteMint.equals(mint) && baseMint.equals(WSOL)) { coinAmt = qAmt; solAmt = bAmt; }
  else throw new Error("pool is not coin/SOL");
  if (coinAmt === 0n) throw new Error("empty pool");
  return (solAmt * 10n ** BigInt(dec) * E6) / (coinAmt * 1_000_000_000n);
}
export async function findPumpSwapPool(conn: Connection, mint: PublicKey): Promise<PublicKey | null> {
  for (const off of [43, 75]) {
    const res = await conn.getProgramAccounts(PUMPSWAP_PROGRAM, { commitment: "confirmed", filters: [{ memcmp: { offset: off, bytes: mint.toBase58() } }], dataSlice: { offset: 0, length: 107 } });
    const o2 = off === 43 ? 75 : 43;
    const ok = res.filter((r) => new PublicKey(Buffer.from(r.account.data).subarray(o2, o2 + 32)).equals(WSOL));
    if (ok.length) return ok[0].pubkey;
  }
  return null;
}

// ---- TWAP + staleness (pure)
export interface PriceSample { tMs: number; priceE6: bigint }
/** Time-weighted average over the last windowMs (default 5 min). Each sample holds until the next one. */
export function twap(samples: PriceSample[], nowMs: number, windowMs = 5 * 60_000): bigint | null {
  if (!samples.length) return null;
  const s = [...samples].sort((a, b) => a.tMs - b.tMs);
  const start = nowMs - windowMs;
  let acc = 0n, total = 0;
  for (let i = 0; i < s.length; i++) {
    const from = Math.max(s[i].tMs, start);
    const to = Math.min(i + 1 < s.length ? s[i + 1].tMs : nowMs, nowMs);
    if (to <= from) continue;
    acc += s[i].priceE6 * BigInt(Math.round(to - from));
    total += Math.round(to - from);
  }
  if (total === 0) return s[s.length - 1].priceE6;
  return acc / BigInt(total);
}
/** Keeper stale-price rejection: refuse non-positive, too-old, or guard-jumping source readings. */
export function checkKeeperPrice(a: { priceE6: bigint; readAtMs: number; nowMs: number; maxAgeMs: number; lastAcceptedE6?: bigint | null; maxJumpBps?: bigint }): { ok: boolean; reason?: string } {
  if (a.priceE6 <= 0n) return { ok: false, reason: "non-positive price" };
  if (a.nowMs - a.readAtMs > a.maxAgeMs) return { ok: false, reason: "stale source price" };
  if (a.lastAcceptedE6 && a.maxJumpBps) {
    const diff = a.priceE6 > a.lastAcceptedE6 ? a.priceE6 - a.lastAcceptedE6 : a.lastAcceptedE6 - a.priceE6;
    if (diff * BPS_DEN > a.lastAcceptedE6 * a.maxJumpBps) return { ok: false, reason: "price jump exceeds guard" };
  }
  return { ok: true };
}
/** Staleness of the on-chain mark (risk-increasing trades are rejected by the core when this is true). */
export const isOracleStale = (curSlot: bigint | number, lastOracleSlot: bigint, maxStaleness: bigint) => BigInt(curSlot) - lastOracleSlot > maxStaleness;

// ═══════════════════════════════════════════════ PER-MARKET LIMITS (soft launch)
/**
 * Soft-launch market: 3x max leverage, $20 per-trade notional cap, ~$100 OI per side.
 * Envelope check: m = 100 -> k5 = 512, liqAtP5 = 100 + ceil(51200/1e4) = 106 -> 618 <= 2000; 2000 + 100 <= 3334. OK.
 * maxLeverage 3x <=> imBps 3334 (ceil(10000/3) = 3334). The core itself enforces imBps; maxLeverage is the UI/client limit.
 */
export const SOFT_LAUNCH_3X_PARAMS = {
  imBps: 3334, mmBps: 2000, liqFeeBps: 100, maxMoveBps: 100, maxLeverage: 3, tradeCapUsd: 20, oiCapUsd: 100,
} as const;
/** ~2 min at ~400 ms/slot: tolerates ~3 missed 30 s keeper updates before risk-increasing trades are blocked. */
export const SOFT_LAUNCH_MAX_STALENESS_SLOTS = 300n;
export const DEFAULT_MAX_LEVERAGE = 10;

/** Minimal shape capsOf needs (MarketEntry from this file or the site's extended type). */
export interface MarketCapsInput {
  maxLeverage?: number; tradeCapUsd?: number; oiCapUsd?: number; imBps?: number; mmBps?: number; liqFeeBps?: number; maxMoveBps?: number;
  quote?: string; softLaunch?: boolean;
}
export interface MarketCaps {
  /** Effective max leverage (entry.maxLeverage ?? 10). */
  maxLeverage: number;
  /** Same as maxLeverage (name used by the site's chain.ts capsOf). */
  maxLev: number;
  /** USD per-trade notional cap, or null when the market has none. */
  tradeCapUsd: number | null;
  oiCapUsd: number | null;
  imBps: number; mmBps: number; liqFeeBps: number; maxMoveBps: number;
  softLaunch: boolean;
}
/** Each market's own limits, falling back to the general defaults (10x, no caps) for entries without the new fields. */
export function capsOf(e?: MarketCapsInput | null): MarketCaps {
  const maxLeverage = e?.maxLeverage ?? DEFAULT_MAX_LEVERAGE;
  return {
    maxLeverage, maxLev: maxLeverage,
    tradeCapUsd: e?.tradeCapUsd ?? null, oiCapUsd: e?.oiCapUsd ?? null,
    imBps: e?.imBps ?? 1000, mmBps: e?.mmBps ?? 600, liqFeeBps: e?.liqFeeBps ?? 50, maxMoveBps: e?.maxMoveBps ?? 100,
    softLaunch: !!(e?.softLaunch || e?.tradeCapUsd),
  };
}

/**
 * Core maxOi (base-token E6, per side) for an OI cap in USD at price priceE6 (USD per token, E6).
 * Units: qty(base E6) = tokens x 1e6; notional(USDC E6) = qty x priceE6 / 1e6.
 *   => qty = usdE6 x 1e6 / priceE6 = usd x 1e12 / priceE6.
 * Floors (never above the USD cap). Throws if the result is 0 or above the core's MAX_OI (1e13).
 */
export function maxOiFor(oiCapUsd: number, priceE6: bigint): bigint {
  if (!(oiCapUsd > 0) || !Number.isFinite(oiCapUsd)) throw new Error("maxOiFor: oiCapUsd must be > 0");
  if (priceE6 <= 0n) throw new Error("maxOiFor: priceE6 must be > 0");
  const usdE6 = BigInt(Math.round(oiCapUsd * 1e6));
  const q = (usdE6 * POS_SCALE) / priceE6;
  if (q <= 0n) throw new Error("maxOiFor: cap rounds to zero base units at this price");
  if (q > 10_000_000_000_000n) throw new Error("maxOiFor: exceeds core MAX_OI (1e13 base E6)");
  return q;
}
/** Inverse: USD notional (E6) of a base quantity at priceE6 (ceil, like the core's notional). */
export const notionalE6Of = (qtyBaseE6: bigint, priceE6: bigint) => ceilDiv(qtyBaseE6 * priceE6, POS_SCALE);
/** Base quantity (E6) worth usdE6 at priceE6 (floor). */
export const qtyForNotionalE6 = (usdE6: bigint, priceE6: bigint) => priceE6 <= 0n ? 0n : (usdE6 * POS_SCALE) / priceE6;

export interface TradeCheck { ok: boolean; reason?: string; notionalE6: bigint; caps: MarketCaps }
/**
 * Pure per-market pre-trade check used by openFromUi: leverage within the market's max, and margin x leverage within
 * the market's per-trade notional cap (if any).
 */
export function checkTradeCaps(e: MarketCapsInput | null | undefined, marginUsdcE6: bigint, leverageX100: bigint): TradeCheck {
  const caps = capsOf(e);
  const notionalE6 = (marginUsdcE6 * leverageX100) / 100n;
  if (marginUsdcE6 < MIN_MARGIN_USDC_E6) return { ok: false, reason: "minimum margin is $5", notionalE6, caps };
  const maxX100 = BigInt(Math.round(caps.maxLeverage * 100));
  if (leverageX100 < 100n || leverageX100 > maxX100) return { ok: false, reason: "leverage must be between 1x and " + caps.maxLeverage + "x on this market", notionalE6, caps };
  if (caps.tradeCapUsd != null) {
    const capE6 = BigInt(Math.round(caps.tradeCapUsd * 1e6));
    if (notionalE6 > capE6) return { ok: false, reason: "per-trade cap on this market is $" + caps.tradeCapUsd + " notional (soft launch); this order is $" + (Number(notionalE6) / 1e6).toFixed(2), notionalE6, caps };
  }
  return { ok: true, notionalE6, caps };
}
/**
 * Collateral the portfolio should hold free for an open: the initial margin the core requires at the MARKET's imBps
 * (max(notional x imBps, notional / leverage)) plus spread + trade fee on the notional, plus a 2% buffer.
 * Never below the legacy margin x 1.05.
 */
export function depositForOpen(marginUsdcE6: bigint, leverageX100: bigint, e?: MarketCapsInput | null, costsBps = 40n): bigint {
  const caps = capsOf(e);
  const notional = (marginUsdcE6 * leverageX100) / 100n;
  const imByBps = ceilDiv(notional * BigInt(caps.imBps), BPS_DEN);
  const imByLev = leverageX100 > 0n ? ceilDiv(notional * 100n, leverageX100) : notional;
  const im = imByBps > imByLev ? imByBps : imByLev;
  const need = im + ceilDiv(notional * costsBps, BPS_DEN);
  const buffered = ceilDiv(need * 102n, 100n);
  const legacy = (marginUsdcE6 * 105n) / 100n;
  return buffered > legacy ? buffered : legacy;
}

// ═══════════════════════════════════════════════ SITE-FACING REGISTRY + HELPERS
/**
 * One entry per listed coin, kept off-chain by the site (the core Market has no base-mint field).
 * `status` "soon" => the UI shows "market opening soon" for that coin and disables trading.
 */
export interface MarketEntry {
  /** pump.fun coin mint (base58). */
  mint: string;
  symbol?: string;
  status: "soon" | "live" | "paused";
  /** Core Market account (base58). Required when live. */
  market?: string;
  /** LP portfolio bound to the PropAMM ctx (base58). Required when live. */
  lpPortfolio?: string;
  /** PropAMM ctx account (base58). Required when live. */
  matcherCtx?: string;
  /** PropAMM matcher program id (base58). Default PROGRAMS.propAmm. */
  matcherProgram?: string;
  /** Keeper wallet that is the market's oracleAuth (base58). Informational for the UI / keeper. */
  oracleKeeper?: string;
  /** Optional PumpSwap pool (base58) for graduated coins. */
  pool?: string;
  // ---- per-market limits (soft launch). Absent = general defaults: 10x, no trade cap, no OI cap shown.
  /** Max leverage offered on this market (3 for the soft launch). Absent = 10. */
  maxLeverage?: number;
  /** Per-trade notional cap in USD (margin x leverage). Absent = no cap. */
  tradeCapUsd?: number;
  /** OI cap per side in USD (the on-chain maxOi is set from this at creation). Absent = none. */
  oiCapUsd?: number;
  imBps?: number; mmBps?: number; liqFeeBps?: number; maxMoveBps?: number;
  /** Quote asset of the coin's pump.fun curve / pool ("PUMP" or "SOL"). */
  quote?: string;
  softLaunch?: boolean;
}
export const isMarketLive = (e: MarketEntry | undefined | null): e is MarketEntry & { market: string; lpPortfolio: string; matcherCtx: string } =>
  !!e && e.status === "live" && !!e.market && !!e.lpPortfolio && !!e.matcherCtx;
export function targetOf(e: MarketEntry): TradeTarget {
  if (!isMarketLive(e)) throw new Error("market opening soon");
  return { market: new PublicKey(e.market), lpPortfolio: new PublicKey(e.lpPortfolio), matcherCtx: new PublicKey(e.matcherCtx) };
}
export function programsOf(e: MarketEntry): ProgramIds {
  return { percolator: PROGRAMS.percolator, matcher: e.matcherProgram ? new PublicKey(e.matcherProgram) : PROGRAMS.propAmm };
}
/** Limit price with slippage tolerance: buys pay up to mark*(1+bps), sells accept down to mark*(1-bps). */
export function limitWithSlippage(markE6: bigint, isBuy: boolean, slippageBps: bigint): bigint {
  return isBuy ? (markE6 * (BPS_DEN + slippageBps)) / BPS_DEN : (markE6 * (BPS_DEN - slippageBps)) / BPS_DEN;
}
export interface OpenFromUi {
  side: Side;
  /** Margin the trader commits (USDC E6). Must be >= MIN_MARGIN_USDC_E6 ($5). */
  marginUsdcE6: bigint;
  /** Leverage x100 (1000 = 10x, max 1000 for imBps 1000). */
  leverageX100: bigint;
  slippageBps?: bigint;
  /** Deposit this much USDC into the portfolio in the same tx (defaults to marginUsdcE6 when the portfolio lacks free capital). */
  depositUsdcE6?: bigint;
}
/**
 * Open from UI inputs. Sizes qty from margin x leverage / mark, sets a slippage-bounded limit, and refuses margin < $5.
 * Note: at exactly 10x the spread (30 bps) + trade fee (10 bps) are charged on top of the 10% initial margin, so the
 * portfolio needs roughly margin x 1.05 of free capital; otherwise the core rejects with insufficientMargin (107).
 */
export async function openFromUi(conn: Connection, owner: PublicKey, e: MarketEntry, a: OpenFromUi): Promise<BuiltTx> {
  // Per-market limits: max leverage (entry.maxLeverage ?? 10) and per-trade notional cap (entry.tradeCapUsd, if set).
  const chk = checkTradeCaps(e, a.marginUsdcE6, a.leverageX100);
  if (!chk.ok) throw new Error(chk.reason);
  const t = targetOf(e); const P = programsOf(e);
  const ms = await readMarket(conn, t.market);
  if (ms.status !== "Active") throw new Error("market is not active");
  const qty = qtyFor(a.marginUsdcE6, a.leverageX100, ms.markPrice);
  if (qty <= 0n) throw new Error("quantity rounds to zero");
  const limitPrice = limitWithSlippage(ms.markPrice, a.side === "long", a.slippageBps ?? 100n);
  let depositUsdcE6 = a.depositUsdcE6;
  if (depositUsdcE6 === undefined) {
    const pv = await readPositions(conn, owner, P);
    const need = depositForOpen(a.marginUsdcE6, a.leverageX100, e);
    depositUsdcE6 = pv.capital < need ? need - pv.capital : 0n;
  }
  return open(conn, owner, { ...t, side: a.side, qty, limitPrice, depositUsdcE6 }, P);
}
/** Close all (or `fraction` of) the owner's position on this market. */
export async function closeFromUi(conn: Connection, owner: PublicKey, e: MarketEntry, opts: { fractionBps?: bigint; slippageBps?: bigint } = {}): Promise<BuiltTx> {
  const t = targetOf(e); const P = programsOf(e);
  const pv = await readPositions(conn, owner, P);
  const pos = pv.positions.find((p) => p.market.equals(t.market));
  if (!pos) throw new Error("no open position on this market");
  const frac = opts.fractionBps ?? BPS_DEN;
  const qty = (pos.qty * frac) / BPS_DEN;
  const ms = await readMarket(conn, t.market);
  // closing a long SELLS (limit = min price); closing a short BUYS (limit = max price)
  const limitPrice = limitWithSlippage(ms.markPrice, pos.side === "short", opts.slippageBps ?? 100n);
  return close(conn, owner, { ...t, side: pos.side, qty, limitPrice }, P);
}
