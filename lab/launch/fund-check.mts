/**
 * Flipside funding check (READ-ONLY: balance reads + rent reads only, never sends a transaction).
 *
 *   cd lab && node --import tsx launch/fund-check.mts [--rpc mainnet|fork] [--write]
 *
 * Prints the funding wallet's public address and its mainnet SOL / USDC balances against the exact soft-launch
 * requirement (60 USDC; SOL = account rents + tx fees + 7 days of 30 s keeper updates + safety buffer).
 * --write also writes lab/FUNDING_REQUIREMENTS.txt (public data only). Never prints keys or RPC URLs.
 */
import fs from "fs";
import path from "path";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import * as F from "../flipside-client.js";
import { MARKET_SIZE, PORTFOLIO_SIZE, INS_RECEIPT_SIZE, PROP_CTX_SIZE } from "../lean/constants.js";
import { LAB, argOf, hasFlag, rpcUrl, redact, pubkeyOfFile, LAUNCH_WALLET_PUBKEY, type Cluster } from "./common.mjs";

const argv = process.argv.slice(2);
const CLUSTER = (argOf(argv, "--rpc") ?? "mainnet") as Cluster;
const DEFAULT_MINT = process.argv[2] ?? "";
const WRITE = hasFlag(argv, "--write");

export const KEEPER_UPDATES_7D = 7 * 24 * 120; // 20,160 updates at one per 30 s
export const PRIORITY_FEE_PER_UPDATE_LAMPORTS = 1_000n; // assumption: keeper txs carry no priority fee today; 1,000 lamports/update reserved anyway
export const BASE_FEE_PER_SIG = 5_000n;

async function main() {
  const conn = new Connection(rpcUrl(CLUSTER), "confirmed");
  const adminFile = path.join(LAB, "secrets", "launch-wallet.json");
  const admin = pubkeyOfFile(adminFile);
  if (admin.toBase58() !== LAUNCH_WALLET_PUBKEY) throw new Error("launch wallet pubkey mismatch");
  const kf = path.join(LAB, "secrets", "keeper-wallet.json");
  const keeper = fs.existsSync(kf) ? pubkeyOfFile(kf) : null;

  const rent = async (n: number) => BigInt(await conn.getMinimumBalanceForRentExemption(n));
  const [rMarket, rPort, rCtx, rIns, rAta, rSys] = await Promise.all([rent(MARKET_SIZE), rent(PORTFOLIO_SIZE), rent(PROP_CTX_SIZE), rent(INS_RECEIPT_SIZE), rent(165), rent(0)]);
  const ataAdmin = getAssociatedTokenAddressSync(F.USDC_MINT, admin);
  const ataInfo = await conn.getAccountInfo(ataAdmin, "confirmed");
  const [solBal, usdcBal, keeperBal] = await Promise.all([
    conn.getBalance(admin, "confirmed").then(BigInt),
    ataInfo ? getAccount(conn, ataAdmin, "confirmed").then((a) => a.amount).catch(() => 0n) : Promise.resolve(0n),
    keeper ? conn.getBalance(keeper, "confirmed").then(BigInt) : Promise.resolve(0n),
  ]);

  const items: [string, bigint][] = [
    ["Market account rent (" + MARKET_SIZE + " B)", rMarket],
    ["PropAMM matcher ctx rent (" + PROP_CTX_SIZE + " B)", rCtx],
    ["LP portfolio rent (" + PORTFOLIO_SIZE + " B)", rPort],
    ["Insurance receipt rent (" + INS_RECEIPT_SIZE + " B)", rIns],
    ...(ataInfo ? [] : [["Admin USDC token account rent (165 B, missing today)", rAta] as [string, bigint]]),
    ["Launch tx fees: create market 2 sigs, LP init 3, insurance 2, keeper funding 1, first oracle push 1 = 9 sigs", 9n * BASE_FEE_PER_SIG],
    ["Keeper wallet rent-exempt minimum (0-byte system account)", rSys],
    ["Keeper updates, 7 days x 120/h = " + KEEPER_UPDATES_7D + " x 5,000 lamports", BigInt(KEEPER_UPDATES_7D) * BASE_FEE_PER_SIG],
    ["Priority-fee reserve, " + KEEPER_UPDATES_7D + " x " + PRIORITY_FEE_PER_UPDATE_LAMPORTS + " lamports (assumption)", BigInt(KEEPER_UPDATES_7D) * PRIORITY_FEE_PER_UPDATE_LAMPORTS],
  ];
  const subtotal = items.reduce((a, [, v]) => a + v, 0n);
  const buffer = (subtotal * 10n + 99n) / 100n; // 10% safety buffer
  const total = subtotal + buffer;
  const recommended = ((total + 999_999n) / 1_000_000n) * 1_000_000n; // round up to 0.001 SOL
  const sol = (l: bigint) => (Number(l) / 1e9).toFixed(9);
  const lines: string[] = [];
  const L = (s: string) => lines.push(s);
  L("Flipside soft-launch funding requirements (public data only)");
  L("Generated " + new Date().toString() + " by launch/fund-check.mts (read-only " + CLUSTER + " reads)");
  L("Coin: " + (DEFAULT_MINT || "(pass the mint as first arg)") + " (SOL pair). Market: 3x, caps per launch flags.");
  L("");
  L("Funding wallet (admin / LP / payer): " + admin.toBase58());
  L("Keeper wallet (oracleAuth, separate hot wallet): " + (keeper ? keeper.toBase58() : "(not created)"));
  L("");
  L("USDC needed: 60.000000  (50 LP seed + 10 insurance)");
  L("");
  L("SOL needed:");
  for (const [k, v] of items) L("  " + sol(v).padStart(13) + "  " + k);
  L("  " + sol(subtotal).padStart(13) + "  subtotal");
  L("  " + sol(buffer).padStart(13) + "  10% safety buffer");
  L("  " + sol(total).padStart(13) + "  total");
  L("  " + sol(recommended).padStart(13) + "  RECOMMENDED (rounded up to 0.001 SOL)");
  L("");
  L("Balances now (" + CLUSTER + "):");
  L("  funding wallet: " + sol(solBal) + " SOL, " + (Number(usdcBal) / 1e6).toFixed(6) + " USDC");
  if (keeper) L("  keeper wallet:  " + sol(keeperBal) + " SOL (launch funds it from the funding wallet)");
  const solShort = recommended > solBal + keeperBal ? recommended - solBal - keeperBal : 0n;
  const usdcShort = 60_000_000n > usdcBal ? 60_000_000n - usdcBal : 0n;
  L("  still to send:  " + sol(solShort) + " SOL, " + (Number(usdcShort) / 1e6).toFixed(6) + " USDC");
  L("");
  L("Notes: traders pay their own portfolio rent (0.002842800 SOL) and USDC account if missing. Keeper cost assumes one");
  L("UpdateOracle per 30 s with no skipped ticks. Nothing here sends a transaction.");
  console.log(lines.join("\n"));
  if (WRITE) { fs.writeFileSync(path.join(LAB, "FUNDING_REQUIREMENTS.txt"), lines.join("\n") + "\n"); console.log("written lab/FUNDING_REQUIREMENTS.txt"); }
  return { recommended, items };
}
main().catch((e) => { console.error("FUND-CHECK ERROR: " + redact(e)); process.exit(1); });
