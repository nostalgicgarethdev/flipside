import { j } from "./lib/api";
import type { MarketEntry as CoreEntry } from "./protocol/flipside-client";
// Mainnet Percolator Lean core (immutable, upgrade authority none) and Toly's USDC DEX.
export const PROGRAM = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB";
export const DEX = "6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn";
export const MATCHER = "7kgJ3z25dW3kvWKb7eh97Z2YrGBcEzLxiBjNjZoqN5Ai";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** One Flipside market (see lab/README.md). unit = tokens per on-chain base unit for display (default 1). */
export type MarketEntry = CoreEntry & { symbol: string; unit?: number; openedAt?: string;
  /** Per-market limits. Absent = general defaults (10x, no trade cap). */
  maxLeverage?: number; tradeCapUsd?: number; oiCapUsd?: number; imBps?: number; mmBps?: number; liqFeeBps?: number; maxMoveBps?: number; quote?: string; softLaunch?: boolean };
/** General defaults for a market with no overrides. */
export const DEFAULT_MAX_LEV = 10;
export const getMarkets = () => j<{ program: string; dex: string; markets: MarketEntry[] }>("/api/markets", 30000);
