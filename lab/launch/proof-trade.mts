import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import * as F from "../flipside-client.js";
import { rpcUrl, loadKeypair, simOrSend, redact } from "./common.mjs";
const EXECUTE = process.argv.includes("--execute");
const conn = new Connection(rpcUrl("mainnet"), "confirmed");
const w = loadKeypair(new URL("../secrets/proof-trader.json", import.meta.url).pathname);
if (w.publicKey.toBase58() !== "7F6zVTfZo8vHL5nPpSoT3Uco5sJ5b3RAsgApsdLEmez3") throw new Error("trader pubkey mismatch");
const entry: any = { mint: "9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump", symbol: "FLIPSIDE", status: "live", market: "D45StJBCJEL9KiMuHwvqv5osuixe1SNLV2CBTAhTbA7v", lpPortfolio: "2YKxAWcbNPAAY58mWMnbvC2ufcf7pURPsnu4MKTd46j2", matcherCtx: "9vwkrhPejbfnAXJgHZs2g62xtbCNX8Kxrh9LawEwH2HT", matcherProgram: F.PROGRAMS.propAmm.toBase58(), unit: 10000, maxLeverage: 3, tradeCapUsd: 5, oiCapUsd: 20, imBps: 3334, mmBps: 2000, liqFeeBps: 100, maxMoveBps: 100, softLaunch: true };
const J = (x: any) => JSON.stringify(x, (_, v) => typeof v === "bigint" ? v.toString() : v);
async function main() {
  const usdc = async () => Number((await getAccount(conn, getAssociatedTokenAddressSync(F.USDC_MINT, w.publicKey)).catch(() => ({ amount: 0n }))).amount) / 1e6;
  console.log("wallet", w.publicKey.toBase58(), "SOL", (await conn.getBalance(w.publicKey)) / 1e9, "USDC", await usdc());
  const ms = await F.readMarket(conn, new PublicKey(entry.market));
  console.log("market", ms.status, "mark", ms.markPrice.toString(), "stale", ms.stale, "age", ms.oracleAgeSlots, "OI", ms.oiLong.toString(), ms.oiShort.toString());
  const pfl = await F.portfolioAddress(w.publicKey);
  const margin = 5_000_000n;
  const steps: [string, () => Promise<F.BuiltTx>][] = [
    ["ensurePortfolio", () => F.ensurePortfolio(conn, w.publicKey)],
    ["depositCollateral", () => F.depositCollateral(conn, w.publicKey, 5_250_000n)],
    ["open long 1x", () => F.openFromUi(conn, w.publicKey, entry, { side: "long", marginUsdcE6: margin, leverageX100: 100n, slippageBps: 150n })],
  ];
  for (const [name, mk] of steps) {
    const b = await mk();
    if (b.tx.instructions.length === 0) { console.log("SKIP", name, "(portfolio exists)"); continue; }
    const r = await simOrSend(conn, b, [w], EXECUTE);
    console.log((r.ok ? "OK   " : "FAIL ") + name + (r.sig ? " sig " + r.sig : r.simulatedOnly ? " [simulated]" : "") + (r.ok ? "" : " err " + J(r.err) + " | " + r.logs.slice(-6).join(" | ")));
    if (!r.ok) break;
    if (!EXECUTE) break; // dry run: only the first not-yet-done step can be simulated independently
  }
  console.log("after SOL", (await conn.getBalance(w.publicKey)) / 1e9, "USDC", await usdc());
  const pv: any = await F.readPositions(conn, w.publicKey);
  console.log("positions", J(pv).slice(0, 2500));
}
main().catch((e) => { console.error("ERR " + redact(e)); process.exit(1); });
