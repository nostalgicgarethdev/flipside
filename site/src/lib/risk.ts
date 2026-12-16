// Preview math for the ticket. The program is the source of truth; these mirror its isolated-margin formulas.
export const RISK = { maxLev: 10, imBps: 1000, mmBps: 600, tradeFeeBps: 10, liqFeeBps: 50 };
export function liqPrice(entry: number, lev: number, isLong: boolean, mmBps = RISK.mmBps, feeBps = RISK.tradeFeeBps) {
  // mmBps is the market's own maintenance margin (600 on 10x markets, 2000 on the 3x soft-launch market)
  if (!entry || !lev) return null;
  const mm = mmBps / 1e4, f = feeBps / 1e4;
  const eff = 1 / lev - f; // margin left per unit notional after the open fee
  return isLong ? entry * (1 - eff) / (1 - mm) : entry * (1 + eff) / (1 + mm);
}
export function pnl(entry: number, mark: number, qty: number, isLong: boolean) { return (isLong ? mark - entry : entry - mark) * qty; }
