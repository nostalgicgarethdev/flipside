// 2026-12-16: top-up: 50 USDC LP + 10 USDC insurance into the EXISTING FLIPSIDE-PERP market, then raise matcher maxFillQty.
import { Connection, PublicKey } from "@solana/web3.js";
import * as F from "../flipside-client.js";
import { rpcUrl, loadKeypair, simOrSend, LAB } from "./common.mjs";
import path from "path";
const conn = new Connection(rpcUrl("mainnet"), "confirmed");
const admin = loadKeypair(path.join(LAB, "secrets", "launch-wallet.json"));
if (admin.publicKey.toBase58() !== "6AG2hdWMXLHvS6tf7b2h5UhfnGDGsGnjqnhTizkgmEG6") throw new Error("wrong wallet");
const market = new PublicKey("D45StJBCJEL9KiMuHwvqv5osuixe1SNLV2CBTAhTbA7v");
const lp = new PublicKey("2YKxAWcbNPAAY58mWMnbvC2ufcf7pURPsnu4MKTd46j2");
const ctx = new PublicKey("9vwkrhPejbfnAXJgHZs2g62xtbCNX8Kxrh9LawEwH2HT");
const SEND = process.argv.includes("--execute");
const out: any = {};
let r = await simOrSend(conn, await F.depositLpCollateral(conn, admin.publicKey, lp, 50_000_000n), [admin], SEND);
console.log("LP deposit", r.ok, r.sig ?? "[sim]", r.ok ? "" : JSON.stringify(r.err)); if (!r.ok) process.exit(1);
r = await simOrSend(conn, (await F.depositInsuranceBundle(conn, admin.publicKey, market, 10_000_000n, new PublicKey("HjrDXQYiHAb2HrHidUSvTaaDjr1THzTyLutEtM7QajaC"))).tx, [admin], SEND);
console.log("Insurance deposit", r.ok, r.sig ?? "[sim]", r.ok ? "" : JSON.stringify(r.err)); if (!r.ok) process.exit(1);
r = await simOrSend(conn, await F.updateLpQuote(conn, admin.publicKey, ctx, { halfSpreadBps: 30n, impactBps: 10n, maxFillQty: 144_765_984n, paused: false }), [admin], SEND);
console.log("maxFillQty update", r.ok, r.sig ?? "[sim]", r.ok ? "" : JSON.stringify(r.err));
