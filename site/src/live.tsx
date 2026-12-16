import { useEffect, useState } from "react";
import { j } from "./lib/api";
import { Link } from "./App";

export type LiveMarket = { mint: string; symbol: string; maxLeverage?: number; tradeCapUsd?: number; oiCapUsd?: number };
const FALLBACK: LiveMarket[] = [{ mint: "9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump", symbol: "FLIPSIDE" }];

export function useLiveMarkets(): LiveMarket[] {
  const [list, setList] = useState<LiveMarket[]>(FALLBACK);
  useEffect(() => {
    let on = true;
    const load = () => j<{ markets: any[] }>("/api/markets", 10000).then((d) => {
      const live = (d.markets ?? []).filter((m) => m.status === "live" && m.market && !m.pauseOpen);
      if (on && live.length) setList(live.map((m) => ({ mint: m.mint, symbol: m.symbol, maxLeverage: m.maxLeverage, tradeCapUsd: m.tradeCapUsd, oiCapUsd: m.oiCapUsd })));
    }).catch(() => {});
    load();
    const iv = setInterval(load, 30000);
    return () => { on = false; clearInterval(iv); };
  }, []);
  return list;
}

export const perpName = (m: LiveMarket) => m.symbol.toUpperCase() + "-PERP";

/** Slim strip under the top banner: solid live dot, each live market, Trade button. */
export function LiveBar() {
  const ms = useLiveMarkets();
  return (
    <div className="livebar" role="status">
      <span className="tt"><i className="dot" />Perps live</span>
      {ms.map((m) => (
        <span key={m.mint} className="lm">
          <i className="dot" /><b>{perpName(m)}</b>
          <Link to={"/trade/" + m.mint} className="btn pri">Trade</Link>
        </span>
      ))}
    </div>
  );
}

/** Hero block on Discover: one row per live market. */
export function LiveList() {
  const ms = useLiveMarkets();
  return (
    <div className="livelist">
      <div className="lh"><i className="dot" /><span className="lbl" style={{ color: "var(--long)" }}>Perps live now</span></div>
      {ms.map((m) => (
        <div key={m.mint} className="lr">
          <i className="dot" />
          <div className="ln"><b>{perpName(m)}</b><span className="muted">Up to {m.maxLeverage ?? 3}x{m.tradeCapUsd ? " · $" + m.tradeCapUsd + " per trade" : ""}{m.oiCapUsd ? " · $" + m.oiCapUsd + " per side" : ""}</span></div>
          <Link to={"/trade/" + m.mint} className="btn pri">Trade</Link>
        </div>
      ))}
    </div>
  );
}
