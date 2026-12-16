/**
 * Flipside soft-launch: ONE command that creates, seeds and lists the first market.
 *
 *   cd lab
 *   node --import tsx launch/launch.mts <mint> [--lp-usdc 13.5 --ins-usdc 2 --trade-cap 5 --oi-cap 20] [--execute] [--rpc fork|mainnet] [--deploy] [--registry-out <file>]
 *        [--symbol FLIPSIDE] [--quote-usd <n> --second-usd <n>] [--state <file>]
 *
 * Default = DRY-RUN: reads the price, builds every transaction, simulates it, prints the plan with exact costs and
 * writes the registry patch to launch/out/_markets.dryrun.ts. Sends NOTHING.
 * --execute on the FORK sends transactions to the local validator only.
 * --execute on MAINNET additionally requires env LAUNCH_CONFIRM=I_APPROVE_MAINNET_SPEND (refused otherwise).
 * The vercel production deploy runs only with --execute AND --deploy (never in a dry run).
 * Never prints key material or RPC URLs.
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import * as F from "../flipside-client.js";
import { parsePropAmmCtx } from "../lean/parsers.js";
import {
  LAB, SITE, argOf, hasFlag, rpcUrl, redact, loadKeypair, ensureKeypairFile, loadPriceModule, simOrSend, patchRegistryText, sleep, sol,
  LAUNCH_WALLET_PUBKEY, chooseUnit, oraclePriceE6, type Cluster,
} from "./common.mjs";

const argv = process.argv.slice(2);
// The mint is a REQUIRED positional argument (no default): the previous launch market (a different coin) was closed on 2026-12-15.
const mintArg = argv.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--rpc", "--registry-out", "--symbol", "--quote-usd", "--second-usd", "--state", "--unit", "--lp-usdc", "--ins-usdc", "--trade-cap", "--oi-cap", "--max-move", "--half-spread", "--impact"].includes(argv[i - 1])));
const EXECUTE = hasFlag(argv, "--execute");
const DEPLOY = hasFlag(argv, "--deploy");
const CLUSTER = (argOf(argv, "--rpc") ?? "mainnet") as Cluster;
const SYMBOL = argOf(argv, "--symbol") ?? "FLIPSIDE";
const STATE = argOf(argv, "--state") ?? path.join(LAB, "launch", "out", "launch-state.json");
const REG_OUT = argOf(argv, "--registry-out");
const E6 = 1_000_000n;
// GO-LIVE overrides (funds limited to the launch wallet 6AG2): trade cap $5, OI cap $20/side, LP 13.5 USDC, insurance 2 USDC
const P = { ...F.SOFT_LAUNCH_3X_PARAMS, tradeCapUsd: Number(argOf(argv, "--trade-cap") ?? 5), oiCapUsd: Number(argOf(argv, "--oi-cap") ?? 20), maxMoveBps: Number(argOf(argv, "--max-move") ?? F.SOFT_LAUNCH_3X_PARAMS.maxMoveBps) };
const LP_USDC = BigInt(Math.round(Number(argOf(argv, "--lp-usdc") ?? 13.5) * 1e6)), INS_USDC = BigInt(Math.round(Number(argOf(argv, "--ins-usdc") ?? 2) * 1e6));
const KEEPER_SOL_BUDGET_LAMPORTS = 134_000_000n; // 0.134 SOL: keeper rent-exempt min + 20,160 updates x 5,000 + priority reserve x 1,000, plus ~10% buffer (see FUNDING_REQUIREMENTS.txt)

const out: string[] = [];
const log = (...a: unknown[]) => { const l = a.map((x) => typeof x === "string" ? x : JSON.stringify(x, (_, v) => typeof v === "bigint" ? v.toString() : v)).join(" "); out.push(l); console.log(l); };
const steps: any[] = [];
function step(name: string, ok: boolean, notes: string, extra: any = {}) { steps.push({ step: name, ok, notes, ...extra }); log((ok ? "OK   " : "FAIL ") + name + " — " + notes); if (!ok) throw new Error("step failed: " + name); }

async function main() {
  const MINT_ARG = mintArg;
  if (!MINT_ARG) throw new Error("usage: launch.mts <mint> [--execute] [--deploy] [--rpc fork|mainnet] [--lp-usdc 13.5] [--ins-usdc 2] [--trade-cap 5] [--oi-cap 20]");
  if (CLUSTER !== "fork" && CLUSTER !== "mainnet") throw new Error("--rpc must be fork or mainnet");
  const mint = new PublicKey(MINT_ARG);
  fs.mkdirSync(path.join(LAB, "launch", "out"), { recursive: true });

  // ── gates
  if (EXECUTE && CLUSTER === "mainnet" && process.env.LAUNCH_CONFIRM !== "I_APPROVE_MAINNET_SPEND") {
    throw new Error("refusing: --execute on mainnet requires env LAUNCH_CONFIRM=I_APPROVE_MAINNET_SPEND (user approval of the spend)");
  }
  if (DEPLOY && !EXECUTE) log("note: --deploy ignored because this is a dry run (needs --execute --deploy)");
  const SEND = EXECUTE;
  log("Flipside launch " + (EXECUTE ? "EXECUTE" : "DRY-RUN") + " | cluster " + CLUSTER + " | mint " + mint.toBase58() + " | send=" + SEND);

  const conn = new Connection(rpcUrl(CLUSTER), "confirmed");
  if (CLUSTER === "fork") {
    const gh = await conn.getGenesisHash();
    if (gh === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("fork RPC reports the mainnet genesis hash; refusing");
  }

  // ── wallets
  let admin: Keypair, keeperPub: PublicKey, keeperKp: Keypair | null = null;
  const secrets = path.join(LAB, "secrets");
  if (CLUSTER === "mainnet") {
    admin = loadKeypair(path.join(secrets, "launch-wallet.json"));
    if (admin.publicKey.toBase58() !== LAUNCH_WALLET_PUBKEY) throw new Error("launch wallet pubkey mismatch");
    // ONLY the funding wallet is used: it is also the keeper (oracleAuth).
    keeperKp = admin; keeperPub = admin.publicKey;
  } else {
    // fork: LOCAL TEST KEYS only (keys-local). Never the real funding wallet.
    admin = loadKeypair(path.join(LAB, "keys-local", "lp.json"));
    keeperKp = loadKeypair(path.join(LAB, "keys-local", "keeper.json"));
    keeperPub = keeperKp.publicKey;
  }
  log("admin/LP/payer wallet: " + admin.publicKey.toBase58());
  log("keeper (oracleAuth) wallet: " + (keeperPub.equals(PublicKey.default) ? "(secrets/keeper-wallet.json not created yet; created on --execute)" : keeperPub.toBase58()));

  // ── 1. price
  const { mod: PM, source } = await loadPriceModule();
  const popts: any = {};
  if (argOf(argv, "--quote-usd")) popts.quoteUsdOverride = Number(argOf(argv, "--quote-usd"));
  if (argOf(argv, "--second-usd")) popts.secondOverride = Number(argOf(argv, "--second-usd"));
  const pr = await PM.readPriceUsd(conn, mint, popts);
  const unit = Number(argOf(argv, "--unit") ?? chooseUnit(pr.priceUsd));
  const priceE6: bigint = oraclePriceE6(pr.priceUsd, unit); // on-chain price per base unit (1 base unit = unit tokens)
  step("1 read price (" + source + ")", priceE6 > 0n, "unit " + unit + " tokens per base unit, on-chain priceE6 " + priceE6 + "; venue " + pr.venue + ", quote " + pr.quoteSymbol + " " + pr.quoteMint + ", priceQuote " + pr.priceQuote + ", quoteUsd " + pr.quoteUsd + " (second " + pr.quoteUsdSecond + ", divergence " + pr.divergencePct + "%), priceUsd " + pr.priceUsd + ", priceE6 " + priceE6 + (pr.notes?.length ? " | " + pr.notes.join("; ") : ""));
  if (pr.quoteSymbol === "OTHER") throw new Error("unsupported quote mint " + pr.quoteMint);

  // ── 2. caps
  const env = F.checkEnvelope({ imBps: BigInt(P.imBps), mmBps: BigInt(P.mmBps), liqFeeBps: BigInt(P.liqFeeBps), maxMoveBps: BigInt(P.maxMoveBps) });
  const maxOi = F.maxOiFor(P.oiCapUsd, priceE6);
  const maxFillQty = F.maxOiFor(P.tradeCapUsd, priceE6);
  const oiUsd = F.notionalE6Of(maxOi, priceE6), fillUsd = F.notionalE6Of(maxFillQty, priceE6);
  step("2 validate caps", env.ok && maxOi > 0n && oiUsd <= BigInt(P.oiCapUsd) * E6, "envelope ok=" + env.ok + "; maxOi " + maxOi + " base E6 = $" + Number(oiUsd) / 1e6 + "/side (cap $" + P.oiCapUsd + "); matcher maxFillQty " + maxFillQty + " = $" + Number(fillUsd) / 1e6 + " (per-trade cap $" + P.tradeCapUsd + "); maxLeverage " + P.maxLeverage + "x");

  // ── balances
  const [solBal, usdcBal] = await Promise.all([
    conn.getBalance(admin.publicKey),
    getAccount(conn, getAssociatedTokenAddressSync(F.USDC_MINT, admin.publicKey)).then((a) => a.amount).catch(() => 0n),
  ]);
  log("admin balances: " + sol(solBal) + " SOL, " + Number(usdcBal) / 1e6 + " USDC (plan: LP 13.5 + insurance 2 USDC)");

  const state: any = { cluster: CLUSTER, mint: mint.toBase58(), priceModule: source, price: { ...pr, priceE6: priceE6.toString() }, maxOi: maxOi.toString(), maxFillQty: maxFillQty.toString(), admin: admin.publicKey.toBase58(), keeper: keeperPub.toBase58(), executed: SEND, steps };
  const signers = [admin, ...(keeperKp ? [keeperKp] : [])];

  // ── 3. create market (maxOi is a CreateMarket parameter: there is no later setter, so the OI cap is set here)
  const params = {
    imBps: BigInt(P.imBps), mmBps: BigInt(P.mmBps), liqFeeBps: BigInt(P.liqFeeBps), maxMoveBps: BigInt(P.maxMoveBps),
    maxStaleness: F.SOFT_LAUNCH_MAX_STALENESS_SLOTS, maxOi,
  };
  const keeperForCreate = keeperPub.equals(PublicKey.default) ? admin.publicKey : keeperPub;
  const mb = await F.createMarketBundle(conn, admin.publicKey, keeperForCreate, mint, priceE6, { params });
  mb.transactions[0].tx.instructions.unshift(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, getAssociatedTokenAddressSync(F.USDC_MINT, admin.publicKey), admin.publicKey, F.USDC_MINT));
  const market = mb.market.publicKey;
  let r = await simOrSend(conn, mb.transactions[0], [...signers, mb.market], SEND);
  step("3 create market (3x params, maxStaleness 300, maxOi cap, oracleAuth = keeper)", r.ok, "market " + market.toBase58() + (r.simulatedOnly ? " [simulated]" : " sig " + r.sig) + (r.ok ? "" : " err " + JSON.stringify(r.err) + " " + r.logs.slice(-4).join(" | ")), { cu: r.cu });
  state.market = market.toBase58(); state.unit = unit;

  // ── 4-7 need the market to exist. In a dry run on a cluster where it does not exist, build what we can and stop.
  let exists = !!(await conn.getAccountInfo(market, "confirmed"));
  for (let i = 0; SEND && !exists && i < 20; i++) { await sleep(2000); exists = !!(await conn.getAccountInfo(market, "confirmed")); }
  if (!exists) {
    log("market account does not exist (dry run: create was only simulated). Steps 4-8 (LP, insurance, matcher, first oracle push) cannot be built/simulated without it.");
    log("Run the end-to-end dry run on the local fork instead: node --import tsx launch/dryrun-fork.mts");
    state.partial = true;
  } else {
    const ms0 = await F.readMarket(conn, market);
    step("3b verify market params on-chain", ms0.imBps === BigInt(P.imBps) && ms0.mmBps === BigInt(P.mmBps) && ms0.maxOi === maxOi && ms0.maxStaleness === 300n && ms0.oracleAuth.equals(keeperForCreate),
      "im " + ms0.imBps + " mm " + ms0.mmBps + " liqFee " + ms0.liqFeeBps + " maxMove " + ms0.maxMoveBps + " maxStaleness " + ms0.maxStaleness + " maxOi " + ms0.maxOi + " mark " + ms0.markPrice + " oracleAuth " + ms0.oracleAuth.toBase58());

    // ── 4. LP seed + PropAMM ctx with maxFillQty = tokens worth the per-trade cap
    const lpb = await F.initLpBundle(conn, admin.publicKey, market, { seedDepositUsdcE6: LP_USDC, maxFillQty, ...(argOf(argv, "--half-spread") !== undefined ? { amm: { halfSpreadBps: BigInt(argOf(argv, "--half-spread")!), impactBps: BigInt(argOf(argv, "--impact") ?? 0), maxFillQty, paused: false } } : {}) });
    r = await simOrSend(conn, lpb.transactions[0], [...signers, lpb.ctx, lpb.lpPortfolio], SEND);
    step("4 LP: PropAMM ctx + LP portfolio + LP seed", r.ok, "ctx " + lpb.ctx.publicKey.toBase58() + " lpPortfolio " + lpb.lpPortfolio.publicKey.toBase58() + (r.simulatedOnly ? " [simulated]" : " sig " + r.sig) + (r.ok ? "" : " err " + JSON.stringify(r.err) + " " + r.logs.slice(-4).join(" | ")), { cu: r.cu });
    state.matcherCtx = lpb.ctx.publicKey.toBase58(); state.lpPortfolio = lpb.lpPortfolio.publicKey.toBase58();

    // ── 5. insurance 10 USDC
    const ib = await F.depositInsuranceBundle(conn, admin.publicKey, market, INS_USDC);
    r = await simOrSend(conn, ib.tx, [...signers, ...(ib.receiptKeypair ? [ib.receiptKeypair] : [])], SEND);
    step("5 insurance deposit", r.ok, "receipt " + ib.receipt.toBase58() + (r.simulatedOnly ? " [simulated]" : " sig " + r.sig) + (r.ok ? "" : " err " + JSON.stringify(r.err)), { cu: r.cu });

    // ── 6. matcher context check (maxFillQty set at init)
    const ci = await conn.getAccountInfo(lpb.ctx.publicKey, "confirmed");
    if (ci) {
      const c = parsePropAmmCtx(Buffer.from(ci.data));
      step("6 matcher ctx maxFillQty cap", c.maxFillQty === maxFillQty, "maxFillQty " + c.maxFillQty + " (expected " + maxFillQty + "), halfSpread " + c.halfSpreadBps + " bps, paused " + c.paused + ". Note: the PropAMM CLAMPS a larger request to maxFillQty (partial fill), it does not reject it");
    } else log("6 matcher ctx not on-chain (dry run simulation only)");

    // ── 7. keeper funding (separate hot keeper wallet gets its SOL budget from the admin wallet)
    if (keeperKp && !keeperPub.equals(admin.publicKey)) {
      const kb = BigInt(await conn.getBalance(keeperPub));
      if (kb < KEEPER_SOL_BUDGET_LAMPORTS) {
        const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: keeperPub, lamports: KEEPER_SOL_BUDGET_LAMPORTS - kb }));
        r = await simOrSend(conn, { label: "fund keeper", tx, signers: [], extraRequiredSigners: [] }, signers, SEND);
        step("7 fund keeper wallet with " + sol(KEEPER_SOL_BUDGET_LAMPORTS - kb) + " SOL", r.ok, "keeper " + keeperPub.toBase58() + (r.simulatedOnly ? " [simulated]" : " sig " + r.sig) + (r.ok ? "" : " err " + JSON.stringify(r.err)));
      } else log("7 keeper wallet already holds " + sol(kb) + " SOL");
    }

    // ── 8. first oracle price (keeper signs)
    if (keeperKp) {
      r = await simOrSend(conn, await F.oracleUpdateTx(conn, keeperPub, market, priceE6), signers, SEND);
      const ms1 = await F.readMarket(conn, market);
      step("8 first oracle price pushed by keeper", r.ok, "mark " + ms1.markPrice + " lastOracleSlot " + ms1.lastOracleSlot + (r.simulatedOnly ? " [simulated]" : " sig " + r.sig) + (r.ok ? "" : " err " + JSON.stringify(r.err)));
    } else log("8 first oracle push skipped: keeper key not available");

    const msF = await F.readMarket(conn, market);
    state.final = { markPrice: msF.markPrice.toString(), insurance: msF.insurance.toString(), maxOi: msF.maxOi.toString(), oiLong: msF.oiLong.toString(), oiShort: msF.oiShort.toString() };
  }

  // ── 9. registry
  const entry: Record<string, unknown> = {
    mint: mint.toBase58(), symbol: SYMBOL, status: "live", market: market.toBase58(),
    ...(state.lpPortfolio ? { lpPortfolio: state.lpPortfolio, matcherCtx: state.matcherCtx } : {}),
    matcherProgram: F.PROGRAMS.propAmm.toBase58(), oracleKeeper: keeperForCreate.toBase58(),
    unit,
    maxLeverage: P.maxLeverage, tradeCapUsd: P.tradeCapUsd, oiCapUsd: P.oiCapUsd,
    imBps: P.imBps, mmBps: P.mmBps, liqFeeBps: P.liqFeeBps, maxMoveBps: P.maxMoveBps,
    quote: pr.quoteSymbol, softLaunch: true, openedAt: new Date().toISOString(),
  };
  const regPath = path.join(SITE, "api", "_markets.ts");
  const patched = patchRegistryText(fs.readFileSync(regPath, "utf8"), entry);
  // The real registry is written only by a completed mainnet --execute launch that also passed --deploy.
  const writeReal = SEND && CLUSTER === "mainnet" && DEPLOY && !state.partial && !!state.lpPortfolio;
  const dest = REG_OUT ?? (writeReal ? regPath : path.join(LAB, "launch", "out", "_markets.dryrun.ts"));
  fs.writeFileSync(dest, patched);
  state.registry = { writtenTo: dest, entry };
  step("9 registry entry (status live, 3x, caps from P)", true, "written to " + path.relative(LAB, dest) + (dest === regPath ? " (REAL registry)" : " (copy; real site/api/_markets.ts untouched)"));

  // ── 10. deploy (only --execute AND --deploy)
  if (EXECUTE && DEPLOY && CLUSTER !== "mainnet") log("10 deploy skipped: --deploy is honoured on mainnet only (fork runs never deploy)");
  else if (EXECUTE && DEPLOY) {
    if (!state.lpPortfolio) throw new Error("not deploying: launch incomplete");
    const d = spawnSync("vercel", ["deploy", "--prod", "--yes", "--token", process.env.VERCEL_TOKEN_ICLOUD ?? "", "--scope", "gareth-lees-projects"], { cwd: SITE, encoding: "utf8" });
    step("10 vercel deploy --prod", d.status === 0, redact((d.stdout ?? "") + (d.stderr ?? "")).split("\n").slice(-3).join(" "));
  } else log("10 deploy skipped (runs only with --execute --deploy)");

  state.steps = steps;
  fs.writeFileSync(STATE, JSON.stringify(state, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
  log("state written to " + path.relative(LAB, STATE));
  log(EXECUTE ? "EXECUTE finished" : "DRY-RUN finished: nothing was sent");
}

main().catch((e) => { console.error("LAUNCH ERROR: " + redact(e)); process.exit(1); });
