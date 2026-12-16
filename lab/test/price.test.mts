import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import * as P from "../launch/price.mjs";

const M = 60_000;

test("twap5m: time-weighted, each sample holds until the next", () => {
  const now = 10 * M;
  // 1.0 for the first 150 s of the window, 2.0 for the last 150 s -> 1.5
  const s = [{ t: now - 5 * M, priceUsd: 1 }, { t: now - 2.5 * M, priceUsd: 2 }];
  assert.ok(Math.abs(P.twap5m(s, now) - 1.5) < 1e-12);
});

test("twap5m: sample before the window carries into it", () => {
  const now = 10 * M;
  const s = [{ t: now - 20 * M, priceUsd: 3 }, { t: now - 1 * M, priceUsd: 4 }];
  // 3.0 for 4 min, 4.0 for 1 min -> 3.2
  assert.ok(Math.abs(P.twap5m(s, now) - 3.2) < 1e-12);
});

test("twap5m: tolerant of few / unordered / future samples", () => {
  const now = 10 * M;
  assert.equal(P.twap5m([{ t: now - 10_000, priceUsd: 0.5 }], now), 0.5);
  assert.equal(P.twap5m([{ t: now, priceUsd: 0.7 }], now), 0.7);
  assert.ok(Number.isNaN(P.twap5m([], now)));
  const un = [{ t: now - 1 * M, priceUsd: 4 }, { t: now - 20 * M, priceUsd: 3 }, { t: now + M, priceUsd: 99 }];
  assert.ok(Math.abs(P.twap5m(un, now) - 3.2) < 1e-12);
  // first sample inside the window: average over the covered part only
  assert.equal(P.twap5m([{ t: now - M, priceUsd: 2 }], now), 2);
});

test("clampStep: moves at most maxMoveBps per step", () => {
  assert.equal(P.clampStep(1_000_000n, 2_000_000n, 100), 1_010_000n);
  assert.equal(P.clampStep(1_000_000n, 500_000n, 100), 990_000n);
  assert.equal(P.clampStep(1_000_000n, 1_005_000n, 100), 1_005_000n);
  assert.equal(P.clampStep(1_000_000n, 995_000n, 100), 995_000n);
  assert.equal(P.clampStep(0n, 123n, 100), 123n);
  // repeated steps converge without overshoot
  let p = 1_000_000n; for (let i = 0; i < 3; i++) p = P.clampStep(p, 5_000_000n, 100);
  assert.equal(p, 1_030_301n);
});

test("curve layout: quote_mint at offset 83, legacy curves -> SOL", () => {
  const mk = (len: number, quote?: string) => { const b = Buffer.alloc(len); b.writeBigUInt64LE(1_073_000_000_000_000n, 8); b.writeBigUInt64LE(1_407_935_143_897n, 16); if (quote) new PublicKey(quote).toBuffer().copy(b, 83); return b; };
  const pump = P.parseBondingCurve(mk(206, P.PUMP_MINT.toBase58()));
  assert.equal(P.quoteSymbolOf(pump.quoteMint), "PUMP");
  const sol = P.parseBondingCurve(mk(206, "11111111111111111111111111111111"));
  assert.equal(P.quoteSymbolOf(sol.quoteMint), "SOL");
  const legacy = P.parseBondingCurve(mk(81));
  assert.equal(legacy.legacy, true); assert.equal(P.quoteSymbolOf(legacy.quoteMint), "SOL");
  assert.equal(P.quoteSymbolOf(P.WSOL_MINT), "SOL");
  assert.equal(P.quoteSymbolOf(P.USDC_MINT), "OTHER");
});

test("curve price: PNS fixture (PUMP-quoted curve) matches DexScreener priceNative 0.001312", () => {
  const px = P.curvePriceQuote({ vTok: 1_072_971_505_093_246n, vQuote: 1_407_935_143_897n }, 6, 6);
  assert.ok(Math.abs(px / 0.001312 - 1) < 0.001, String(px));
  const usd = px * 0.002344;
  assert.ok(Math.abs(usd / 0.000003066 - 1) < 0.01, String(usd));
  // SOL curve: 30 SOL virtual / 1.073B tokens, 9 vs 6 decimals
  const sol = P.curvePriceQuote({ vTok: 1_073_000_000_000_000n, vQuote: 30_000_000_000n }, 6, 9);
  assert.ok(Math.abs(sol - 30 / 1_073_000_000) < 1e-15);
});

test("pool layout + price: effective quote reserves (vault + virtual_quote_reserves)", () => {
  const b = Buffer.alloc(301);
  b.writeUInt16LE(0, 9);
  new PublicKey("83Sak13y3trqxSNS7FwqEvfA3FAA2QfGLLXSEf3rpump").toBuffer().copy(b, 43);
  P.PUMP_MINT.toBuffer().copy(b, 75);
  b.writeBigUInt64LE(728_845_483_277n, 245);
  const p = P.parsePool(b);
  assert.equal(p.quoteMint.toBase58(), P.PUMP_MINT.toBase58());
  assert.equal(p.virtualQuote, 728_845_483_277n);
  // negative virtual (i128)
  const n = Buffer.from(b); n.writeBigInt64LE(-1n, 245); n.writeBigInt64LE(-1n, 253); // i128 -1 = all 16 bytes 0xff 
  assert.equal(P.parsePool(n).virtualQuote, -1n);
  // PUMPCAT fixture: raw ratio 0.0002257, effective 0.0010731 ~ DexScreener 0.001069
  const r = P.poolPriceQuote({ coinIsBase: true, baseAmt: 860_040_247_055_224n, quoteAmt: 194_077_609_199n, virtualQuote: p.virtualQuote, baseDec: 6, quoteDec: 6 });
  assert.ok(Math.abs(r.priceQuote / 0.001073116 - 1) < 1e-5, String(r.priceQuote));
  assert.equal(r.quoteSideRaw, 194_077_609_199n);
  // legacy pool (short account) -> virtual 0
  assert.equal(P.parsePool(Buffer.alloc(211)).virtualQuote, 0n);
});

test("pool price: inverted pool (coin on the quote side), SOL 9 decimals", () => {
  const r = P.poolPriceQuote({ coinIsBase: false, baseAmt: 369_361_357_998n, quoteAmt: 184_313_490_645_876n, virtualQuote: 0n, baseDec: 9, quoteDec: 6 });
  assert.ok(Math.abs(r.priceQuote / 0.00000200398 - 1) < 1e-5, String(r.priceQuote));
  assert.equal(r.quoteSideRaw, 369_361_357_998n);
});

test("PUMP/USDC pool fixture -> PUMP/USD ~0.00235", () => {
  const px = P.uiRatio(8_762_636_920_346n, 6, 3_726_369_675_365_232n, 6);
  assert.ok(Math.abs(px / 0.0023515 - 1) < 1e-4, String(px));
});

test("divergence: symmetric pct, rejects beyond threshold", () => {
  assert.ok(Math.abs(P.divergencePct(100, 101) - (1 / 100.5) * 100) < 1e-12);
  assert.equal(P.divergencePct(5, 5), 0);
  assert.equal(P.divergencePct(0, 5), Infinity);
  assert.ok(P.divergencePct(1.0, 1.03) > 2);
  assert.ok(P.divergencePct(1.0, 1.01) < 2);
});

test("usdToE6 rounds to nearest micro-dollar", () => {
  assert.equal(P.usdToE6(0.000003066), 3n);
  assert.equal(P.usdToE6(0.0000035), 4n);
  assert.equal(P.usdToE6(1.2345675), 1_234_568n);
});
