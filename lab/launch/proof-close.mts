// Close the 7F6z proof position on a market and withdraw ALL its free capital back to 7F6z's own USDC ATA.
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import * as F from "../flipside-client.js";
import { rpcUrl, loadKeypair, simOrSend, redact, sleep } from "./common.mjs";
const EXECUTE = process.argv.includes("--execute");
const conn = new Connection(rpcUrl("mainnet"), "confirmed");
const w = loadKeypair(new URL("../secrets/proof-trader.json", import.meta.url).pathname);
if (w.publicKey.toBase58() !== "7F6zVTfZo8vHL5nPpSoT3Uco5sJ5b3RAsgApsdLEmez3") throw new Error("trader pubkey mismatch");
const entry: any = { mint: "9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump", symbol: "FLIPSIDE", status: "live", market: "D45StJBCJEL9KiMuHwvqv5osuixe1SNLV2CBTAhTbA7v", lpPortfolio: "2YKxAWcbNPAAY58mWMnbvC2ufcf7pURPsnu4MKTd46j2", matcherCtx: "9vwkrhPejbfnAXJgHZs2g62xtbCNX8Kxrh9LawEwH2HT", matcherProgram: F.PROGRAMS.propAmm.toBase58(), unit: 10000, maxLeverage: 3 };
const J = (x: any) => JSON.stringify(x, (_, v) => typeof v === "bigint" ? v.toString() : v);
const usdc = async () => Number((await getAccount(conn, getAssociatedTokenAddressSync(F.USDC_MINT, w.publicKey)).catch(() => ({ amount: 0n }))).amount) / 1e6;
async function step(name: string, b: F.BuiltTx) { const r = await simOrSend(conn, b, [w], EXECUTE); console.log((r.ok ? "OK   " : "FAIL ") + name + (r.sig ? " sig " + r.sig : " [sim]") + (r.ok ? "" : " err " + J(r.err) + " | " + r.logs.slice(-6).join(" | "))); return r.ok; }
console.log("before SOL", (await conn.getBalance(w.publicKey)) / 1e9, "USDC", await usdc());
let pv = await F.readPositions(conn, w.publicKey);
if (pv.positions.length) { if (!(await step("close long", await F.closeFromUi(conn, w.publicKey, entry, { slippageBps: 150n })))) process.exit(1); if (EXECUTE) await sleep(2000); }
pv = await F.readPositions(conn, w.publicKey);
console.log("after close", J({ capital: pv.capital, equity: pv.equity, locked: pv.totalLockedMm, pos: pv.positions.length, flat: pv.flatPendingPnl }));
if (pv.flatPendingPnl !== 0n) { await step("realize", await F.realize(conn, w.publicKey)); if (EXECUTE) await sleep(2000); pv = await F.readPositions(conn, w.publicKey); console.log("after realize capital", pv.capital.toString()); }
if (EXECUTE && pv.capital > 0n) await step("withdraw " + pv.capital, await F.withdrawCollateral(conn, w.publicKey, pv.capital));
console.log("after SOL", (await conn.getBalance(w.publicKey)) / 1e9, "USDC", await usdc());
