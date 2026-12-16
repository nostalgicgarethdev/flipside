/**
 * Fabricated stand-in coins for the LOCAL fork dry run only: two pump.fun bonding-curve accounts (+ their mints),
 * one SOL-quoted (primary) and one PUMP-quoted (secondary, with a stand-in PUMP mint). Addresses are random test
 * keypairs, not real coins. Writes solana account JSON files to launch/out/standins/ and standins.json.
 */
import fs from "fs";
import path from "path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { LAB } from "./common.mjs";
import { bondingCurvePda, PUMP_PROGRAM, PUMP_MINT } from "./price.mjs";

const OUT = path.join(LAB, "launch", "out", "standins");
fs.mkdirSync(OUT, { recursive: true });
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function acct(pubkey: PublicKey, owner: string, data: Buffer) {
  const f = path.join(OUT, pubkey.toBase58() + ".json");
  fs.writeFileSync(f, JSON.stringify({ pubkey: pubkey.toBase58(), account: { lamports: 10_000_000, data: [data.toString("base64"), "base64"], owner, executable: false, rentEpoch: 0, space: data.length } }));
  return f;
}
function mintData(decimals: number) {
  const b = Buffer.alloc(82); b.writeBigUInt64LE(1_000_000_000_000_000n, 36); b[44] = decimals; b[45] = 1; return b;
}
function curveData(vTok: bigint, vQuote: bigint, quoteMint: PublicKey | null) {
  const b = Buffer.alloc(151);
  b.writeBigUInt64LE(vTok, 8); b.writeBigUInt64LE(vQuote, 16); b.writeBigUInt64LE(vTok * 8n / 10n, 24); b.writeBigUInt64LE(vQuote * 8n / 10n, 32);
  b.writeBigUInt64LE(1_000_000_000_000_000n, 40); b[48] = 0;
  if (quoteMint) quoteMint.toBuffer().copy(b, 83); // else default pubkey = SOL
  return b;
}
const solMint = Keypair.generate().publicKey;
const pumpCoinMint = Keypair.generate().publicKey;
const files = [
  acct(solMint, TOKEN, mintData(6)),
  acct(bondingCurvePda(solMint), PUMP_PROGRAM.toBase58(), curveData(1_073_000_000_000_000n, 30_000_000_000n, null)),
  acct(pumpCoinMint, TOKEN, mintData(6)),
  acct(bondingCurvePda(pumpCoinMint), PUMP_PROGRAM.toBase58(), curveData(1_073_000_000_000_000n, 1_310_000_000_000n, PUMP_MINT)),
  acct(PUMP_MINT, TOKEN, mintData(6)),
];
const info = { solMint: solMint.toBase58(), solCurve: bondingCurvePda(solMint).toBase58(), pumpCoinMint: pumpCoinMint.toBase58(), pumpCurve: bondingCurvePda(pumpCoinMint).toBase58(), files };
fs.writeFileSync(path.join(OUT, "standins.json"), JSON.stringify(info, null, 2));
console.log(JSON.stringify(info));
