import { useEffect, useMemo, useState } from "react";
import { getDiscover, getCoin, MIN_POOL_USD, type Coin } from "../lib/api";
import { usd, price, pct, cls, age, isMint } from "../lib/fmt";
import { Link, nav } from "../App";
import { Contours } from "../fx";
import { LiveList, useLiveMarkets } from "../live";

type Filter = "trending" | "ready" | "curve" | "live";
type Sort = "vol" | "mcap" | "chg" | "new";
export function stageOf(c: { stage: string; liquidityUsd: number | null; market: any }) {
  if (c.market) return { key: "live", label: "Perps live", chip: "chip live" };
  if (c.stage === "curve") return { key: "curve", label: "Bonding curve", chip: "chip" };
  if ((c.liquidityUsd ?? 0) >= MIN_POOL_USD) return { key: "ready", label: "Opening soon", chip: "chip iris" };
  return { key: "thin", label: "Pool too thin", chip: "chip warn" };
}

export function Avatar({ src, sym }: { src: string | null; sym: string }) {
  const [bad, setBad] = useState(false);
  return <div className="av">{src && !bad ? <img src={src} alt="" loading="lazy" onError={() => setBad(true)} /> : (sym || "?").slice(0, 3).toUpperCase()}</div>;
}

function Card({ c, i }: { c: Coin; i: number }) {
  const st = stageOf(c);
  const depth = Math.min(1, (c.liquidityUsd ?? 0) / MIN_POOL_USD);
  return (
    <Link to={"/trade/" + c.mint} className="card fadein">
      <div className="top" style={{ animationDelay: i * 25 + "ms" }}>
        <Avatar src={c.image} sym={c.symbol} />
        <div style={{ minWidth: 0 }}>
          <div className="nm">{c.name}</div>
          <div className="sub">${c.symbol}{c.createdAt ? " · " + age(c.createdAt) : ""}</div>
        </div>
        <span className={st.chip + " badge"}>{st.label}</span>
      </div>
      <div className="row">
        <div><div className="lbl">Market cap</div><div className="big" style={{ marginTop: 4 }}>{usd(c.mcapUsd, 2)}</div></div>
        <div style={{ textAlign: "right" }}><div className="lbl">{c.change1h != null ? "1h" : "Price"}</div><div className={"num " + cls(c.change1h)} style={{ marginTop: 6, fontSize: 13.5 }}>{c.change1h != null ? pct(c.change1h) : price(c.priceUsd)}</div></div>
      </div>
      {st.key === "live" || st.key === "ready" ? (
        <div className="kv">
          <div><div className="lbl">Pool depth</div><div className="v">{usd(c.liquidityUsd, 1)}</div></div>
          <div><div className="lbl">Vol 24h</div><div className="v">{usd(c.vol24, 1)}</div></div>
          <div><div className="lbl">24h</div><div className={"v " + cls(c.change24h)}>{pct(c.change24h)}</div></div>
        </div>
      ) : (
        <div style={{ borderTop: "1px solid var(--line)", paddingTop: 12 }}>
          <div className="row" style={{ marginBottom: 7 }}><span className="lbl">Depth to perps</span><span className="lbl" style={{ color: "var(--text)" }}>{c.stage === "curve" ? "0%" : Math.round(depth * 100) + "%"}</span></div>
          <div className="meter"><i style={{ width: (c.stage === "curve" ? 0 : depth * 100) + "%" }} /></div>
          <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>{c.stage === "curve" ? "Perps can open after it graduates to PumpSwap." : "Perps need " + usd(MIN_POOL_USD, 0) + " in its pool so the price is hard to push."}</div>
        </div>
      )}
    </Link>
  );
}

export default function Discover() {
  const [data, setData] = useState<{ coins: Coin[] } | null>(null);
  const [err, setErr] = useState("");
  const [f, setF] = useState<Filter>("trending");
  const [sort, setSort] = useState<Sort>("vol");
  const [q, setQ] = useState(() => new URLSearchParams(location.search).get("q") ?? "");
  const [ca, setCa] = useState("");
  useEffect(() => { let on = true; const load = () => getDiscover().then((d) => on && setData(d)).catch((e) => on && setErr(e.message)); load(); const iv = setInterval(load, 30000); return () => { on = false; clearInterval(iv); }; }, []);
  const liveMk = useLiveMarkets();
  const [extra, setExtra] = useState<Coin[]>([]);
  // Live markets whose coin is missing from the trending/discover list still belong in "Perps live".
  useEffect(() => {
    let on = true;
    if (!data) return;
    const have = new Set(data.coins.map((c) => c.mint));
    const missing = liveMk.filter((m) => !have.has(m.mint));
    Promise.all(missing.map((m) => getCoin(m.mint).then((d): Coin => ({ mint: d.mint, name: d.name, symbol: d.symbol, image: d.image, stage: d.stage, priceUsd: d.priceUsd, mcapUsd: d.mcapUsd, vol24: d.vol24, change1h: d.change1h, change24h: d.change24h, liquidityUsd: d.liquidityUsd, pool: d.pool, createdAt: d.createdAt, market: m.mint })).catch((): Coin => ({ mint: m.mint, name: m.symbol, symbol: m.symbol, image: null, stage: "graduated", priceUsd: null, mcapUsd: null, vol24: null, change1h: null, change24h: null, liquidityUsd: null, pool: null, createdAt: null, market: m.mint })))).then((xs) => { if (on) setExtra(xs); });
    return () => { on = false; };
  }, [data, liveMk]);
  const coins = useMemo(() => {
    const base = data?.coins ?? [];
    const liveSet = new Set(liveMk.map((m) => m.mint));
    const merged = base.map((c) => (liveSet.has(c.mint) && !c.market ? { ...c, market: c.mint } : c));
    const have = new Set(merged.map((c) => c.mint));
    return [...extra.filter((c) => !have.has(c.mint) && liveSet.has(c.mint)), ...merged];
  }, [data, extra, liveMk]);
  const counts = useMemo(() => ({ trending: coins.filter((c) => c.stage === "graduated").length, ready: coins.filter((c) => stageOf(c).key === "ready").length, curve: coins.filter((c) => c.stage === "curve").length, live: new Set([...coins.filter((c) => c.market).map((c) => c.mint), ...liveMk.map((m) => m.mint)]).size }, [liveMk]), [coins]);
  const list = useMemo(() => {
    let l = coins.filter((c) => f === "trending" ? c.stage === "graduated" : f === "ready" ? stageOf(c).key === "ready" : f === "curve" ? c.stage === "curve" : !!c.market);
    if (q.trim()) { const s = q.trim().toLowerCase(); l = l.filter((c) => c.name.toLowerCase().includes(s) || c.symbol.toLowerCase().includes(s) || c.mint === q.trim()); }
    const k: Record<Sort, (c: Coin) => number> = { vol: (c) => c.vol24 ?? -1, mcap: (c) => c.mcapUsd ?? -1, chg: (c) => c.change1h ?? -999, new: (c) => c.createdAt ?? 0 };
    return [...l].sort((a, b) => k[sort](b) - k[sort](a));
  }, [coins, f, sort, q]);
  const ready = coins.filter((c) => stageOf(c).key === "ready");
  const totalVol = coins.reduce((s, c) => s + (c.vol24 ?? 0), 0);
  return (
    <div className="wrap">
      <section className="hero">
        <div className="panel hero-l">
          <Contours />
          <span className="lbl">Leverage for pump.fun</span>
          <h2>Long or short pump.fun coins. Up to 3x at launch, 10x on deeper markets.</h2>
          <p>Pick a coin, pick a side, pick your leverage. Prices come from the coin's own pool, and liquidity providers back the other side and earn the fees. Everything settles on Solana.</p>
          <LiveList />
          <form className="paste" onSubmit={(e) => { e.preventDefault(); if (isMint(ca)) nav("/trade/" + ca.trim()); }}>
            <input className="field" value={ca} onChange={(e) => setCa(e.target.value)} placeholder="Paste a pump.fun CA" aria-label="Contract address" />
            <button className="btn pri" disabled={!isMint(ca)}>Open coin</button>
          </form>
        </div>
        <div className="panel hero-r">
          <div className="stat"><div className="lbl">Coins tracked</div><div className="v">{data ? coins.length : "—"}</div><div className="s">Trending on PumpSwap and live on the curve</div></div>
          <div className="stat"><div className="lbl">Deep enough pools</div><div className="v">{data ? ready.length : "—"}</div><div className="s">Pool deep enough for a fair price</div></div>
          <div className="stat"><div className="lbl">Spot volume 24h</div><div className="v">{data ? usd(totalVol, 1) : "—"}</div><div className="s">Across the coins shown</div></div>
          <div className="stat"><div className="lbl">Max leverage</div><div className="v">3x now</div><div className="s">Each market sets its own limit. 10x on deeper markets. Isolated per coin.</div></div>
        </div>
      </section>
      <div className="dhead">
        <h1>Explore</h1>
        <div className="seg" role="tablist">
          {([["trending", "Trending"], ["ready", "Ready"], ["curve", "On curve"], ["live", "Perps live"]] as [Filter, string][]).map(([k, l]) => (
            <button key={k} className={f === k ? "on" : ""} onClick={() => setF(k)} role="tab" aria-selected={f === k}>{l}<i>{(counts as any)[k]}</i></button>
          ))}
        </div>
        <div className="dtools">
          <input className="field" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter" aria-label="Filter" />
          <select className="field" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort">
            <option value="vol">Volume 24h</option><option value="mcap">Market cap</option><option value="chg">1h change</option><option value="new">Newest</option>
          </select>
        </div>
      </div>
      {err && <div className="panel empty">Couldn't load coins right now. {err}</div>}
      {!data && !err && <div className="grid">{Array.from({ length: 9 }).map((_, i) => <div key={i} className="skel" style={{ height: 196 }} />)}</div>}
      {data && list.length === 0 && <div className="panel empty">{f === "live" ? "No perp markets are open yet. Coins move here once a market is created and its LP pool is seeded. See Earn for how that works." : "Nothing matches."}</div>}
      <div className="grid">{list.map((c, i) => <Card key={c.mint} c={c} i={i} />)}</div>
    </div>
  );
}
