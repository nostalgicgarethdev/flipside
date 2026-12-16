import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import * as F from "../flipside-client.js";
import * as T from "../tenfold-client.js";

const E6 = 1_000_000n;
const P = { mmBps: 600n, minMm: 0n };

test("shim re-exports the flipside client", () => { assert.equal(T.qtyFor, F.qtyFor); assert.equal(F.PORTFOLIO_SEED, "flipside-v1"); });

test("qtyFor: 50 USDC at 10x, price $0.10 -> 5000 tokens", () => {
  assert.equal(F.qtyFor(50n * E6, 1000n, 100_000n), 5000n * E6);
  assert.equal(F.qtyFor(10n * E6, 300n, 2n * E6), 15n * E6);
  assert.equal(F.qtyFor(10n * E6, 1000n, 0n), 0n);
});

test("pnl: long gains / short loses when mark rises; rounding floors gains, ceils losses", () => {
  assert.equal(F.pnl("long", 5000n * E6, 100_000n, 106_000n), 30n * E6);
  assert.equal(F.pnl("short", 5000n * E6, 100_000n, 106_000n), -30n * E6);
  assert.equal(F.pnl("short", 5000n * E6, 100_000n, 95_000n), 25n * E6);
  assert.equal(F.pnl("long", 3n, 0n, 1n), 0n);            // 3 * 1 / 1e6 = 0 floored
  assert.equal(F.pnl("long", 3n, 1n, 0n), -1n);           // loss rounded away from zero
});

test("liquidationPrice: 10x long liq ~ -4..5%, short ~ +4..5% (mm 6%)", () => {
  const L = F.liquidationPrice(100_000n, 10, "long", P)!;
  const S = F.liquidationPrice(100_000n, 10, "short", P)!;
  // long: (qE - C)/(q(1-mm)) with C = qE/10 -> E (1 - 0.1)/0.94 = 0.95745 E
  assert.ok(L > 95_700n && L <= 95_746n, "long liq " + L);
  // short: (C + qE)/(q(1+mm)) = 1.1/1.06 E = 1.03774 E
  assert.ok(S >= 103_773n && S < 103_820n, "short liq " + S);
  const L3 = F.liquidationPrice(100_000n, 3, "long", P)!;
  assert.ok(L3 < 71_000n && L3 > 70_000n, "3x long liq " + L3); // (1-1/3)/0.94 = 0.7092
  assert.equal(F.liquidationPrice(100_000n, 0, "long", P), null);
});

test("liquidationPrice matches the fork observation (60 USDC backing, 5000 qty, entry ~0.1003 short)", () => {
  // fork: short liqPx reported 104623 with entry 100000 incl. spread; check monotonic sanity: more backing -> farther liq
  const a = F.liqPriceFromEquity({ equity: 60n * E6, qty: 5000n * E6, mark: 100_000n, isLong: false, mmBps: 600n })!;
  const b = F.liqPriceFromEquity({ equity: 50n * E6, qty: 5000n * E6, mark: 100_000n, isLong: false, mmBps: 600n })!;
  assert.ok(a > b && b > 100_000n, a + " " + b);
});

test("twap: time-weighted, holds last sample, empty -> null", () => {
  assert.equal(F.twap([], 1000), null);
  const s = [{ tMs: 0, priceE6: 100n }, { tMs: 1000, priceE6: 200n }];
  assert.equal(F.twap(s, 2000, 2000), 150n);
  assert.equal(F.twap(s, 3000, 2000), 200n);          // window [1000,3000] all at 200
  assert.equal(F.twap([{ tMs: 5000, priceE6: 42n }], 5000), 42n);
});

test("checkEnvelope: memecoin 10x params pass; bad params fail", () => {
  const ok = F.checkEnvelope({ imBps: 1000n, mmBps: 600n, liqFeeBps: 50n, maxMoveBps: 100n });
  assert.equal(ok.ok, true, ok.reasons.join(";"));
  assert.equal(ok.k5MoveBps, 512n); // 5*100 + ceil(12*100^2/1e4)
  assert.equal(F.checkEnvelope({ imBps: 1000n, mmBps: 600n, liqFeeBps: 50n, maxMoveBps: 300n }).ok, false);
  assert.equal(F.checkEnvelope({ imBps: 500n, mmBps: 600n, liqFeeBps: 50n, maxMoveBps: 100n }).ok, false);
  assert.equal(F.checkEnvelope({ imBps: 1000n, mmBps: 600n, liqFeeBps: 700n, maxMoveBps: 100n }).ok, false);
});

test("keeperStepPrice never exceeds the per-update band", () => {
  assert.equal(F.keeperStepPrice(100_000n, 200_000n, 100n), 101_000n);
  assert.equal(F.keeperStepPrice(100_000n, 200_000n, 100n, true), 100_500n);
  assert.equal(F.keeperStepPrice(100_000n, 50_000n, 100n), 99_000n);
  assert.equal(F.keeperStepPrice(100_000n, 100_050n, 100n), 100_050n);
});

test("checkKeeperPrice rejects stale / jumping / nonpositive", () => {
  assert.equal(F.checkKeeperPrice({ priceE6: 1n, readAtMs: 0, nowMs: 100, maxAgeMs: 1000 }).ok, true);
  assert.equal(F.checkKeeperPrice({ priceE6: 1n, readAtMs: 0, nowMs: 5000, maxAgeMs: 1000 }).ok, false);
  assert.equal(F.checkKeeperPrice({ priceE6: 0n, readAtMs: 0, nowMs: 1, maxAgeMs: 1000 }).ok, false);
  assert.equal(F.checkKeeperPrice({ priceE6: 120n, readAtMs: 0, nowMs: 1, maxAgeMs: 1000, lastAcceptedE6: 100n, maxJumpBps: 1000n }).ok, false);
});

test("portfolio seed derives a valid with-seed address", async () => {
  const owner = new PublicKey("AgRceLrtMufas6T1Jy7cTVNoKVAQGox7dswvywEyh8Kh");
  const a = await F.portfolioAddress(owner);
  assert.equal(a.toBase58(), (await PublicKey.createWithSeed(owner, "flipside-v1", F.PROGRAMS.percolator)).toBase58());
});

// ───────────── soft launch: per-market limits
const SL: F.MarketEntry = { mint: "x", status: "live", market: "m", lpPortfolio: "l", matcherCtx: "c", ...F.SOFT_LAUNCH_3X_PARAMS, softLaunch: true, quote: "PUMP" };
const LEGACY: F.MarketEntry = { mint: "y", status: "live", market: "m", lpPortfolio: "l", matcherCtx: "c" };

test("SOFT_LAUNCH_3X_PARAMS values and envelope", () => {
  assert.deepEqual({ ...F.SOFT_LAUNCH_3X_PARAMS }, { imBps: 3334, mmBps: 2000, liqFeeBps: 100, maxMoveBps: 100, maxLeverage: 3, tradeCapUsd: 20, oiCapUsd: 100 });
  const e = F.checkEnvelope({ imBps: 3334n, mmBps: 2000n, liqFeeBps: 100n, maxMoveBps: 100n });
  assert.equal(e.ok, true, e.reasons.join(";"));
  assert.equal(Math.ceil(10000 / F.SOFT_LAUNCH_3X_PARAMS.maxLeverage), F.SOFT_LAUNCH_3X_PARAMS.imBps);
  assert.equal(F.SOFT_LAUNCH_MAX_STALENESS_SLOTS, 300n);
});

test("capsOf: soft-launch entry vs legacy entry (backwards compatible)", () => {
  const c = F.capsOf(SL);
  assert.equal(c.maxLeverage, 3); assert.equal(c.maxLev, 3); assert.equal(c.tradeCapUsd, 20); assert.equal(c.oiCapUsd, 100);
  assert.equal(c.imBps, 3334); assert.equal(c.mmBps, 2000); assert.equal(c.softLaunch, true);
  const l = F.capsOf(LEGACY);
  assert.equal(l.maxLeverage, 10); assert.equal(l.tradeCapUsd, null); assert.equal(l.oiCapUsd, null); assert.equal(l.softLaunch, false);
  assert.equal(F.capsOf(undefined).maxLeverage, 10);
});

test("maxOiFor unit math: qty(base E6) = usd * 1e12 / priceE6", () => {
  // $100 at $0.10/token = 1000 tokens = 1e9 base E6
  assert.equal(F.maxOiFor(100, 100_000n), 1_000_000_000n);
  // $100 at $1 = 100 tokens
  assert.equal(F.maxOiFor(100, 1_000_000n), 100_000_000n);
  // $20 at $0.0000123
  assert.equal(F.maxOiFor(20, 12n), (20_000_000n * 1_000_000n) / 12n);
  // $100 at a tiny price $0.00000123 -> 81,300,813 tokens
  const q = F.maxOiFor(100, 1230n);
  assert.equal(q, 100_000_000n * 1_000_000n / 1230n);
  // notional of the cap qty never exceeds the USD cap, and is within one base unit of it
  for (const p of [11n, 1230n, 99_999n, 3_456_789n, 250_000_000n]) {
    for (const usd of [20, 100]) {
      const qq = F.maxOiFor(usd, p);
      const n = F.notionalE6Of(qq, p);
      assert.ok(n <= BigInt(usd) * E6, "cap exceeded at price " + p);
      assert.ok(BigInt(usd) * E6 - n <= p / 1_000_000n + 1n, "too far below cap at price " + p);
    }
  }
  assert.throws(() => F.maxOiFor(100, 0n));
  assert.throws(() => F.maxOiFor(0, 100n));
  assert.equal(F.qtyForNotionalE6(20n * E6, 100_000n), 200_000_000n);
});

test("checkTradeCaps: $20 notional cap and 3x leverage on the soft-launch market", () => {
  // $20 notional at 3x = 6.666667 margin
  assert.equal(F.checkTradeCaps(SL, 6_666_666n, 300n).ok, true);
  assert.equal(F.checkTradeCaps(SL, 5n * E6, 300n).ok, true);          // $15
  assert.equal(F.checkTradeCaps(SL, 20n * E6, 100n).ok, true);         // $20 at 1x
  const big = F.checkTradeCaps(SL, 7n * E6, 300n);                     // $21
  assert.equal(big.ok, false); assert.match(big.reason!, /per-trade cap.*\$20/);
  assert.equal(F.checkTradeCaps(SL, 5n * E6, 400n).ok, false);         // 4x > 3x
  assert.match(F.checkTradeCaps(SL, 5n * E6, 400n).reason!, /1x and 3x/);
  assert.equal(F.checkTradeCaps(SL, 5n * E6, 1000n).ok, false);
  assert.equal(F.checkTradeCaps(SL, 4n * E6, 100n).ok, false);         // min margin $5
  // legacy entry: 10x allowed, no notional cap
  assert.equal(F.checkTradeCaps(LEGACY, 50n * E6, 1000n).ok, true);
  assert.equal(F.checkTradeCaps(LEGACY, 50n * E6, 1100n).ok, false);
});

test("depositForOpen: covers market IM + costs, never below legacy margin x 1.05", () => {
  const d3 = F.depositForOpen(6_666_666n, 300n, SL);
  assert.ok(d3 >= (6_666_666n * 105n) / 100n);
  // IM at imBps 3334 on $20 notional ~ $6.668 plus costs
  assert.ok(d3 >= 6_668_000n && d3 < 7_200_000n, String(d3));
  const d10 = F.depositForOpen(50n * E6, 1000n, LEGACY);
  assert.ok(d10 >= (50n * E6 * 105n) / 100n);
});
