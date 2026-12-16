/**
 * Flipside oracle keeper: pushes the coin's USD price (SOL-quoted by default, PUMP-quoted supported) to the market
 * every 30 s. Read-only price reads; the only transaction it sends is core UpdateOracle, signed by the keeper wallet
 * (= the market's oracleAuth).
 *
 *   cd lab
 *   node --import tsx launch/keeper.mts [--market <addr>] [--mint <mint>] [--rpc fork|mainnet] [--once]
 *        [--interval 30] [--state <launch-state.json>]
 *   market/mint default to launch/out/launch-state.json written by launch.mts.
 *   Mainnet loop in the background:  nohup node --import tsx launch/keeper.mts >> launch/out/keeper.log 2>&1 &
 *
 * Rules: target = 5-minute time-weighted average of reads; each push moves at most maxMoveBps (1%) from the ON-CHAIN
 * oracle price (clampStep), and never more than the core's own band (halved on consecutive slots); at most one
 * UpdateOracle per slot; RPC errors back off exponentially. If the price read fails (incl. the two-source
 * divergence check) NOTHING is pushed; after HALT_AFTER consecutive failures the keeper halts with a clear log.
 * Fork-only test hook: --fork-target-usd <n> replaces the read target (refused on mainnet).
 * Logs prices, slots and signatures only. Never logs keys or RPC URLs.
 */
import fs from "fs";
import path from "path";
import { Connection, PublicKey } from "@solana/web3.js";
import * as F from "../flipside-client.js";
import { LAB, oraclePriceE6, argOf, hasFlag, rpcUrl, redact, loadKeypair, loadPriceModule, simOrSend, sleep, type Cluster } from "./common.mjs";

const argv = process.argv.slice(2);
const CLUSTER = (argOf(argv, "--rpc") ?? "mainnet") as Cluster;
const ONCE = hasFlag(argv, "--once");
const INTERVAL_MS = Number(argOf(argv, "--interval") ?? 30) * 1000;
const STATE = argOf(argv, "--state") ?? path.join(LAB, "launch", "out", "launch-state.json");
const HALT_AFTER = 10;
const WINDOW_MS = Number(argOf(argv, "--twap") ?? 300) * 1000; // TWAP window in seconds (default 5 min)

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a.map((x) => typeof x === "string" ? x : JSON.stringify(x, (_, v) => typeof v === "bigint" ? v.toString() : v)));

async function main() {
  if (CLUSTER !== "fork" && CLUSTER !== "mainnet") throw new Error("--rpc must be fork or mainnet");
  const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
  const marketS = argOf(argv, "--market") ?? st.market;
  const mintS = argOf(argv, "--mint") ?? st.mint;
  if (!marketS || !mintS) throw new Error("need --market and --mint (or a launch state file)");
  const market = new PublicKey(marketS), mint = new PublicKey(mintS);
  const UNIT = Number(argOf(argv, "--unit") ?? st.unit ?? 1); // tokens per on-chain base unit (launch state)
  const forkTarget = argOf(argv, "--fork-target-usd");
  if (forkTarget !== undefined && CLUSTER !== "fork") throw new Error("--fork-target-usd is a fork-only test hook");

  const conn = new Connection(rpcUrl(CLUSTER), "confirmed");
  if (CLUSTER === "fork" && (await conn.getGenesisHash()) === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("fork RPC reports mainnet genesis; refusing");

  const kf = CLUSTER === "fork" ? path.join(LAB, "keys-local", "keeper.json") : path.join(LAB, "secrets", "launch-wallet.json");
  const keeper = loadKeypair(kf);
  const ms0 = await F.readMarket(conn, market);
  if (!ms0.oracleAuth.equals(keeper.publicKey)) throw new Error("keeper wallet " + keeper.publicKey.toBase58() + " is not the market's oracleAuth " + ms0.oracleAuth.toBase58());
  const { mod: PM, source } = await loadPriceModule();
  log("keeper start | cluster", CLUSTER, "| market", market.toBase58(), "| mint", mint.toBase58(), "| keeper", keeper.publicKey.toBase58(), "| price module", source, "| unit", UNIT, "| interval", INTERVAL_MS / 1000 + "s", ONCE ? "| once" : "");

  const samplesFile = path.join(LAB, "launch", "out", "keeper-samples-" + market.toBase58() + ".json");
  let samples: { t: number; priceUsd: number }[] = fs.existsSync(samplesFile) ? JSON.parse(fs.readFileSync(samplesFile, "utf8")) : [];
  let fails = 0, rpcFails = 0, stop = false;
  process.on("SIGINT", () => { stop = true; }); process.on("SIGTERM", () => { stop = true; });

  async function tick(): Promise<"ok" | "skip" | "halt"> {
    // 1. read price (divergence failure throws inside readPriceUsd)
    let pr: any = null;
    try {
      const popts: any = {};
      if (argOf(argv, "--quote-usd")) popts.quoteUsdOverride = Number(argOf(argv, "--quote-usd"));
      if (argOf(argv, "--second-usd")) popts.secondOverride = Number(argOf(argv, "--second-usd"));
      pr = await PM.readPriceUsd(conn, mint, popts);
      if (!(pr.priceUsd > 0) || BigInt(pr.priceE6) <= 0n) throw new Error("non-positive price");
      if (pr.divergencePct > (popts.maxDivergencePct ?? 2)) throw new Error("divergence " + pr.divergencePct + "%");
    } catch (e) {
      fails++;
      const msg = redact(e);
      const divergence = /diverge/i.test(msg);
      log((divergence ? "PRICE CHECK FAILED (divergence)" : "PRICE READ FAILED") + ": " + msg + " — nothing pushed (" + fails + "/" + HALT_AFTER + ")");
      if (fails >= HALT_AFTER || (divergence && fails >= 3)) { log("KEEPER HALT: price could not be validated; the oracle is left unchanged and will go stale (risk-increasing trades stop). Fix the price source and restart."); return "halt"; }
      return "skip";
    }
    fails = 0;
    const now = Date.now();
    samples.push({ t: now, priceUsd: pr.priceUsd });
    samples = samples.filter((s) => s.t >= now - 2 * WINDOW_MS);
    fs.writeFileSync(samplesFile, JSON.stringify(samples));
    let targetUsd = PM.twap5m(samples, now);
    if (forkTarget !== undefined) targetUsd = Number(forkTarget);
    const targetE6 = oraclePriceE6(targetUsd, UNIT); // per base unit (1 base unit = UNIT tokens)

    // 2. on-chain price and slot
    const ms = await F.readMarket(conn, market);
    const slot = BigInt(await conn.getSlot("confirmed"));
    if (slot <= ms.lastOracleSlot) { log("skip: already updated in slot", slot.toString(), "(one update per slot)"); return "skip"; }
    const prev = ms.markPrice;
    let next: bigint = PM.clampStep(prev, targetE6, Number(ms.maxMoveBps));
    // never exceed the core's own band (halved when this lands in the slot right after the last update)
    const coreStep: bigint = F.keeperStepPrice(prev, targetE6, ms.maxMoveBps, slot <= ms.lastOracleSlot + 1n);
    if ((next > prev && coreStep < next) || (next < prev && coreStep > next)) next = coreStep;
    const moveBps = prev > 0n ? Number(((next > prev ? next - prev : prev - next) * 10000n) / prev) : 0;

    // 3. push (even an unchanged price is pushed: it is the heartbeat that keeps the oracle fresh)
    const r = await simOrSend(conn, await F.oracleUpdateTx(conn, keeper.publicKey, market, next), [keeper], true);
    const after = await F.readMarket(conn, market);
    log("tick | quote", pr.quoteSymbol, "| priceQuote", pr.priceQuote, "| quoteUsd", pr.quoteUsd, "(2nd", pr.quoteUsdSecond + ", div", pr.divergencePct.toFixed(3) + "%)", "| spotUsd", pr.priceUsd, "| twap5m", targetUsd, "| onchain", prev.toString(), "->", next.toString(), "(move", moveBps, "bps) | mark after", after.markPrice.toString(), "| slot", slot.toString(), "|", r.ok ? "sig " + r.sig : "FAILED " + JSON.stringify(r.err));
    if (!r.ok) throw new Error("UpdateOracle failed: " + JSON.stringify(r.err));
    return "ok";
  }

  for (;;) {
    const t0 = Date.now();
    let res: "ok" | "skip" | "halt" = "skip";
    try { res = await tick(); if (res === "ok") rpcFails = 0; }
    catch (e) { rpcFails++; log("RPC/other error: " + redact(e) + " (backoff " + rpcFails + ")"); }
    if (res === "halt") process.exit(2);
    if (ONCE || stop) break;
    const backoff = rpcFails ? Math.min(INTERVAL_MS * 2 ** rpcFails, 5 * 60_000) : INTERVAL_MS;
    await sleep(Math.max(1000, backoff - (Date.now() - t0)));
  }
  log("keeper exit");
}
main().catch((e) => { console.error("KEEPER ERROR: " + redact(e)); process.exit(1); });
