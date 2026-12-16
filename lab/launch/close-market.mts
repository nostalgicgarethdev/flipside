/**
 * Close a Flipside market and reclaim everything the program allows, using ONLY the launch wallet (6AG2...).
 *   cd lab && node --import tsx launch/close-market.mts [--execute] [--state launch/out/launch-state.json]
 * Default = DRY RUN (simulates every step independently, sends nothing). Each tx is simulated before it is sent;
 * a failed simulation stops the run. Order: LP collateral -> insurance shares -> close LP portfolio -> close InsReceipt
 * -> ResolveMarket -> TombstoneMarket -> CloseAccount(market). The PropAMM ctx (owned by the third-party matcher program) has no close op.
 */
import fs from "fs";
import path from "path";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import * as F from "../flipside-client.js";
import { resolveMarket, tombstoneMarket, closeAccount, startWindDown } from "../lean/instructions.js";
import { LAB, argOf, hasFlag, rpcUrl, redact, loadKeypair, simOrSend, LAUNCH_WALLET_PUBKEY } from "./common.mjs";

const argv = process.argv.slice(2);
const EXECUTE = hasFlag(argv, "--execute");
const st = JSON.parse(fs.readFileSync(argOf(argv, "--state") ?? path.join(LAB, "launch", "out", "launch-state.json"), "utf8"));
const conn = new Connection(rpcUrl("mainnet"), "confirmed");
const w = loadKeypair(path.join(LAB, "secrets", "launch-wallet.json"));
if (w.publicKey.toBase58() !== LAUNCH_WALLET_PUBKEY) throw new Error("wallet mismatch");
const market = new PublicKey(st.market), lpPfl = new PublicKey(st.lpPortfolio);
const log: any[] = [];
const usdc = async () => Number((await getAccount(conn, getAssociatedTokenAddressSync(F.USDC_MINT, w.publicKey)).catch(() => ({ amount: 0n }))).amount) / 1e6;
const say = (s: string) => console.log(s);
async function run(name: string, mk: () => Promise<F.BuiltTx>): Promise<boolean> {
  try {
    const b = await mk();
    const r = await simOrSend(conn, b, [w], EXECUTE);
    const ok = r.ok;
    log.push({ step: name, ok, sig: r.sig ?? null, simulatedOnly: r.simulatedOnly, err: ok ? null : r.err, tail: ok ? [] : r.logs.slice(-3) });
    say((ok ? "OK   " : "FAIL ") + name + (r.sig ? " sig " + r.sig : r.simulatedOnly ? " [simulated]" : "") + (ok ? "" : " err " + JSON.stringify(r.err) + " | " + r.logs.slice(-3).join(" | ")));
    return ok;
  } catch (e) { log.push({ step: name, ok: false, err: redact(e) }); say("FAIL " + name + " " + redact(e)); return false; }
}
const mkTx = async (label: string, ix: any): Promise<F.BuiltTx> => {
  const tx = new Transaction().add(ix); tx.feePayer = w.publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return { label, tx, signers: [], extraRequiredSigners: [] };
};
async function main() {
  const sol0 = await conn.getBalance(w.publicKey), usdc0 = await usdc();
  say("mode " + (EXECUTE ? "EXECUTE" : "DRY-RUN") + " | wallet " + w.publicKey.toBase58() + " | SOL " + sol0 / 1e9 + " USDC " + usdc0);
  let ms = await F.readMarket(conn, market);
  say("market " + market.toBase58() + " status " + ms.status + " insurance " + ms.insurance + " totalShares " + ms.totalInsShares + " OI " + ms.oiLong + "/" + ms.oiShort + " admin " + (ms.marketAdmin?.toBase58() ?? "none"));
  const pInfo = await conn.getAccountInfo(lpPfl, "confirmed");
  const pf = pInfo && pInfo.data.readUInt32LE(0) !== 0 ? F.parsePortfolio(Buffer.from(pInfo.data)) : null;
  say("LP portfolio capital " + (pf ? (pf as any).capital : "gone") + " legs " + (pf ? JSON.stringify((F as any).openLegs ? (F as any).openLegs(pf).length : "?") : "-"));
  const ins = await F.readInsuranceShares(conn, market, w.publicKey);
  say("insurance receipt " + ins.receipt?.toBase58() + " shares " + ins.shares + " value " + ins.valueE6 + " ready " + JSON.stringify(ins.withdrawReady, (_, v) => typeof v === "bigint" ? v.toString() : v));

  let ok = true;
  if (pf && (pf as any).capital > 0n) ok = await run("1 LP withdraw collateral", () => F.withdrawLpCollateral(conn, w.publicKey, lpPfl, (pf as any).capital));
  else say("1 LP capital already 0");
  if (ok && ins.receipt && ins.shares > 0n) ok = await run("2 insurance withdraw all shares", () => F.withdrawInsuranceBundle(conn, w.publicKey, market, ins.receipt!, ins.shares));
  else if (ok) say("2 no insurance shares");
  if (ok && pInfo && pf) ok = await run("3 close LP portfolio (rent -> wallet)", () => mkTx("closeLpPortfolio", closeAccount(F.PROGRAMS.percolator, { account: lpPfl, authority: w.publicKey, destination: w.publicKey })));
  if (ok && ins.receipt) ok = await run("4 close insurance receipt (rent -> wallet)", () => mkTx("closeInsReceipt", closeAccount(F.PROGRAMS.percolator, { account: ins.receipt!, authority: w.publicKey, destination: w.publicKey })));
  // Market has no admin (burned): StartWindDown is permissionless once the oracle is older than maxStaleness (the keeper is stopped).
  ms = await F.readMarket(conn, market);
  if (ok && ms.status === "Active") {
    if (!ms.stale) { say("4b market oracle is not stale yet (age " + ms.oracleAgeSlots + " slots, max " + ms.maxStaleness + "): cannot start wind-down permissionlessly"); ok = false; }
    else ok = await run("4b start wind-down (oracle stale, permissionless)", () => mkTx("startWindDown", startWindDown(F.PROGRAMS.percolator, { market, caller: w.publicKey })));
  }
  if (ok && EXECUTE) {
    ms = await F.readMarket(conn, market);
    const need = ms.raw.windDownSlot + ms.raw.exitWindow + 2n;
    say("wind-down status " + ms.status + " windDownSlot " + ms.raw.windDownSlot + " exitWindow " + ms.raw.exitWindow + "; waiting for slot " + need);
    for (let i = 0; i < 120; i++) { if (BigInt(await conn.getSlot("confirmed")) >= need) break; await new Promise((r) => setTimeout(r, 1500)); }
  }
  ms = await F.readMarket(conn, market);
  if (ok && ms.status === "Resolved") say("5 market already Resolved");
  else if (ok && ms.status === "Tombstoned") say("5/6 market already Tombstoned");
  else if (ok) ok = await run("5 resolve market", () => mkTx("resolve", resolveMarket(F.PROGRAMS.percolator, { dex: F.DEX, market })));
  ms = await F.readMarket(conn, market);
  if (ok && ms.status === "Tombstoned") say("6 already tombstoned");
  else if (ok) ok = await run("6 tombstone market", () => mkTx("tombstone", tombstoneMarket(F.PROGRAMS.percolator, { market })));
  if (ok) ok = await run("7 close market account (rent -> wallet)", () => mkTx("closeMarket", closeAccount(F.PROGRAMS.percolator, { account: market, authority: w.publicKey, destination: w.publicKey })));
  const sol1 = await conn.getBalance(w.publicKey), usdc1 = await usdc();
  say("after: SOL " + sol1 / 1e9 + " (delta " + (sol1 - sol0) / 1e9 + ") USDC " + usdc1 + " (delta " + (usdc1 - usdc0).toFixed(6) + ")");
  fs.writeFileSync(path.join(LAB, "launch", "out", EXECUTE ? "close-state.json" : "close-dryrun.json"), JSON.stringify({ log, sol0, sol1, usdc0, usdc1 }, null, 2));
}
main().catch((e) => { console.error("CLOSE ERROR: " + redact(e)); process.exit(1); });
