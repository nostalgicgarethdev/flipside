import { useEffect, useMemo, useRef, useState } from "react";
import { createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { useWallet } from "@solana/wallet-adapter-react";
import { getCoin, getCandles, getDiscover, MIN_POOL_USD, type Coin, type CoinDetail } from "../lib/api";
import { usd, price, pct, cls, age, short } from "../lib/fmt";
import { RISK, liqPrice } from "../lib/risk";
import { Link } from "../App";
import { useConnect } from "../wallet";
import { Avatar, stageOf } from "./Discover";
import { PublicKey } from "@solana/web3.js";
import { conn, fc, fromE6, pxUsd, toE6, target, tradable, useSend, capsOf, MIN_USD, SLIPPAGE_BPS } from "../lib/chain";
import { useAccount, useRegistry, PositionsTable, CollateralBox, TxNote, type Account } from "./Account";
import type { MarketEntry } from "../protocol";

const TFS = ["1m", "5m", "15m", "1h", "4h", "1d"];

function Chart({ pool, liq, entry }: { pool: string | null; liq: number | null; entry: number | null }) {
  const el = useRef<HTMLDivElement>(null); const chart = useRef<IChartApi>(); const ser = useRef<ISeriesApi<"Candlestick">>();
  const lines = useRef<any[]>([]);
  const [tf, setTf] = useState("5m"); const [note, setNote] = useState<string>("");
  useEffect(() => {
    const c = createChart(el.current!, { autoSize: true, layout: { background: { color: "transparent" }, textColor: "#8C84A6", fontFamily: "Geist Mono, monospace", fontSize: 11 },
      grid: { vertLines: { color: "rgba(43,35,66,.55)" }, horzLines: { color: "rgba(43,35,66,.55)" } }, rightPriceScale: { borderColor: "#2B2342" }, timeScale: { borderColor: "#2B2342", timeVisible: true },
      crosshair: { vertLine: { color: "#5f587a", labelBackgroundColor: "#1B1530" }, horzLine: { color: "#5f587a", labelBackgroundColor: "#1B1530" } } });
    ser.current = c.addCandlestickSeries({ upColor: "#34D399", downColor: "#F4617F", wickUpColor: "#34D399", wickDownColor: "#F4617F", borderVisible: false, priceFormat: { type: "price", precision: 10, minMove: 1e-10 } });
    chart.current = c; return () => c.remove();
  }, []);
  useEffect(() => {
    if (!pool) { setNote("Chart appears once this coin has a PumpSwap pool."); return; }
    let on = true; setNote("Loading chart");
    const load = () => getCandles(pool, tf).then((d) => { if (!on) return; const cs = d.candles.map((k) => ({ ...k, time: k.time as UTCTimestamp }));
      const last = cs[cs.length - 1]?.close ?? 1; const prec = Math.max(2, Math.min(12, 4 - Math.floor(Math.log10(last))));
      ser.current?.applyOptions({ priceFormat: { type: "price", precision: prec, minMove: Math.pow(10, -prec) } });
      ser.current?.setData(cs); setNote(cs.length ? "" : "No trades in this window yet."); }).catch(() => on && setNote("Chart data is busy. Retrying."));
    load(); const iv = setInterval(load, 30000); return () => { on = false; clearInterval(iv); };
  }, [pool, tf]);
  useEffect(() => {
    const s = ser.current; if (!s) return; lines.current.forEach((l) => s.removePriceLine(l)); lines.current = [];
    if (liq) lines.current.push(s.createPriceLine({ price: liq, color: "#F4617F", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "Liq." }));
    if (entry) lines.current.push(s.createPriceLine({ price: entry, color: "#A48BFF", lineStyle: 2, lineWidth: 1, axisLabelVisible: false, title: "Entry" }));
  }, [liq, entry]);
  return (
    <div className="panel">
      <div className="chart-h">{TFS.map((t) => <button key={t} className={"tf" + (t === tf ? " on" : "")} onClick={() => setTf(t)}>{t.toUpperCase()}</button>)}<span className="lbl" style={{ marginLeft: "auto" }}>Spot price · USD</span></div>
      <div className="chartbox"><div ref={el} style={{ position: "absolute", inset: 0 }} />{note && <div className="chartnote">{note}</div>}</div>
    </div>
  );
}

function Ticket({ coin, entry, acct }: { coin: CoinDetail; entry: MarketEntry | null; acct: Account }) {
  const { publicKey } = useWallet(); const { open } = useConnect(); const { run, busy, msg } = useSend();
  const [long, setLong] = useState(true); const [amt, setAmt] = useState(""); const [lev, setLev] = useState(3);
  const live = tradable(entry);
  const caps = capsOf(entry); const maxLev = live ? caps.maxLev : 10; const levNow = Math.min(lev, maxLev);
  const [ms, setMs] = useState<fc.MarketState | null>(null);
  useEffect(() => { if (!live || !entry) return; let on = true; const ld = () => fc.readMarket(conn, new PublicKey(entry.market!)).then((m) => on && setMs(m)).catch(() => {}); ld(); const iv = setInterval(ld, 10000); return () => { on = false; clearInterval(iv); }; }, [live, entry?.market]);
  const p = live && ms ? pxUsd(ms.markPrice, entry) : coin.priceUsd ?? 0;
  const margin = Number(amt) || 0; const size = margin * levNow; const fee = size * RISK.tradeFeeBps / 1e4;
  const liq = p ? liqPrice(p, levNow, long, live ? caps.mmBps : RISK.mmBps) : null;
  const move = liq && p ? Math.abs(liq / p - 1) * 100 : null;
  const risk = levNow <= 2 ? "Low" : levNow <= 5 ? "Medium" : "High";
  const capMargin = caps.tradeCapUsd ? Math.floor((caps.tradeCapUsd / levNow) * 100) / 100 : null;
  const free = fromE6(acct.pos?.capital);
  const need = Math.max(0, margin * 1.05 - free);
  const paused = !!(entry as any)?.pauseOpen;
  const err = paused ? "Upgrading market, back shortly. New positions are paused; closing still works." : !margin ? "" : margin < MIN_USD ? "Minimum margin is $" + MIN_USD + "." : live && caps.tradeCapUsd && size > caps.tradeCapUsd + 1e-9 ? "Soft launch cap: max " + usd(caps.tradeCapUsd, 0) + " per trade. At " + levNow + "x that is " + usd(capMargin!) + " margin." : need > acct.usdc ? "You need " + usd(need) + " more USDC in your wallet." : ms?.stale ? "Price feed is catching up. Trading resumes in a moment." : "";
  const go = () => {
    if (!entry || !ms) return;
    run((long ? "Long " : "Short ") + levNow + "x", (o) => fc.openFromUi(conn, o, entry, { side: long ? "long" : "short", marginUsdcE6: toE6(margin), leverageX100: BigInt(levNow * 100), slippageBps: SLIPPAGE_BPS })).then(() => { setAmt(""); acct.refresh(); });
  };
  return (
    <div className="panel ticket">
      <div className="tabsline"><button className="on">{(coin.symbol || "COIN").toUpperCase()}-PERP</button><a href={"https://pump.fun/coin/" + coin.mint} target="_blank" rel="noreferrer"><button>Spot on pump.fun</button></a></div>
      <div className="side"><button className={"l" + (long ? " on" : "")} onClick={() => setLong(true)}>Long</button><button className={"s" + (!long ? " on" : "")} onClick={() => setLong(false)}>Short</button></div>
      <div className="tk">
        <div className="inbox"><div className="row"><span className="lbl">Margin</span><span className="lbl">{publicKey && live ? "Wallet " + usd(acct.usdc) + (free ? " · free " + usd(free) : "") : "USDC · min $" + MIN_USD}</span></div><input inputMode="decimal" placeholder="0.00" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ""))} aria-label="Margin in USDC" /></div>
        <div className="pcts">{(capMargin && live ? [...new Set([5, 6, capMargin].filter((v) => v >= MIN_USD && v <= capMargin))] : [10, 25, 50, 100]).map((v) => <button key={v} onClick={() => setAmt(String(v))}>{v} USDC</button>)}</div>
        <div className="lev" style={{ ["--p" as any]: maxLev > 1 ? ((levNow - 1) / (maxLev - 1)) * 100 + "%" : "0%" }}>
          <div className="row"><span className="lbl">Leverage <b style={{ color: "var(--text)", fontSize: 13, marginLeft: 6 }}>{levNow}x</b></span><span className="lbl">{live ? "This market max " + maxLev + "x" : "Up to 10x on deeper markets"}</span></div>
          <input type="range" min={1} max={maxLev} step={1} value={levNow} onChange={(e) => setLev(Number(e.target.value))} aria-label="Leverage" />
          <div className="ticks">{Array.from({ length: maxLev }, (_, i) => i + 1).map((t) => <span key={t} className={t === levNow ? "on" : ""}>{t}x</span>)}</div>
          <div className="row" style={{ marginTop: 8 }}><span className="lbl">Risk</span><span className={"lbl " + (risk === "High" ? "down" : risk === "Low" ? "up" : "")}>{risk}</span></div>
        </div>
        <div className="sum">
          <div className="row"><span>Position size</span><span>{size ? usd(size) : "$0.00"}</span></div>
          {live && caps.tradeCapUsd ? <div className="row"><span>Trade cap (soft launch)</span><span>{usd(caps.tradeCapUsd, 0)}</span></div> : null}
          <div className="row"><span>Entry (est.)</span><span>{price(p)}</span></div>
          <div className="row"><span>Liquidation (est.)</span><span className="down">{liq ? price(liq) : "-"}{move ? " (" + (long ? "-" : "+") + move.toFixed(1) + "%)" : ""}</span></div>
          <div className="row"><span>Open fee ({(RISK.tradeFeeBps / 100).toFixed(2)}%)</span><span>{usd(fee)}</span></div>
          <div className="row"><span>Max loss</span><span>{margin ? usd(margin) : "Your margin"}</span></div>
        </div>
        {!live ? (
          <div className="soon">
            <div className="row" style={{ justifyContent: "flex-start", gap: 10 }}><span className="chip iris">Opening soon</span><b>{(coin.symbol || "This coin").toUpperCase()}-PERP market opening soon</b></div>
            <p>Trading opens once this coin's price feed is running and its LP pool is seeded. Until then you can preview size, fees and liquidation here.</p>
            <Link to="/trade" className="btn">See all markets</Link>
          </div>
        ) : !publicKey ? <button className="go btn pri" onClick={open}>Connect wallet</button>
          : <button className={"go " + (long ? "l" : "s")} disabled={paused || !margin || !!err || !!busy || !ms} onClick={go}>{busy ? "Confirm in wallet..." : (long ? "Long " : "Short ") + (coin.symbol || "") + " " + lev + "x"}</button>}
        {live && caps.soft && <div className="softnote"><b>Soft launch.</b> Max {maxLev}x, {caps.tradeCapUsd ? "max " + usd(caps.tradeCapUsd, 0) + " per trade, " : ""}{caps.oiCapUsd ? "market open interest capped at " + usd(caps.oiCapUsd, 0) + " per side. " : ""}Limits rise as the pool grows. Unaudited software: only trade what you can lose.</div>}
        {live && (err || paused) && <div className="txnote bad">{err}</div>}
        <TxNote msg={msg} />
        <div className="muted" style={{ fontSize: 11.5, marginTop: 10, lineHeight: 1.5 }}>{live ? "Entries and liquidations use the market's on-chain oracle price, which moves in small guarded steps. Orders fill within 1.5% of it or not at all." : "Estimates use the live spot price. On chain, entries and liquidations use the market's guarded oracle price."}</div>
      </div>
    </div>
  );
}

function Road({ coin, live }: { coin: CoinDetail; live: boolean }) {
  const grad = coin.stage === "graduated"; const deep = (coin.liquidityUsd ?? 0) >= MIN_POOL_USD;
  const steps = [
    { ok: coin.isPump, t: "Born on pump.fun", d: "Perps are only offered on coins launched on pump.fun." },
    { ok: grad, t: "Graduated to PumpSwap", d: grad ? "Its price now comes from a real AMM pool." : "Still on the bonding curve." },
    { ok: deep, t: "Pool depth " + usd(MIN_POOL_USD, 0) + " or more", d: "Now " + usd(coin.liquidityUsd, 1) + ". Thin pools are too cheap to push around." },
    { ok: live, t: "Price feed live", d: "A keeper posts a 5-minute average of the pool price on chain." },
    { ok: live, t: "LP pool seeded", d: "Liquidity providers fund the side traders bet against." },
    { ok: live, t: (coin.symbol || "Coin").toUpperCase() + "-PERP opens", d: "Then anyone can trade it. Each market sets its own max leverage and size caps." },
  ];
  return (
    <div className="panel" style={{ marginTop: 14 }}>
      <div className="panel-h"><b>Road to perps</b><span className="lbl">{steps.filter((s) => s.ok).length}/{steps.length}</span></div>
      <div className="road">{steps.map((s, i) => <div key={i} className={"step" + (s.ok ? " ok" : "")}><span className="dot" /><div><div className="t">{s.t}</div><div className="d">{s.d}</div></div></div>)}</div>
    </div>
  );
}

function MarketList() {
  const [coins, setCoins] = useState<Coin[] | null>(null);
  useEffect(() => { getDiscover().then((d) => setCoins(d.coins)).catch(() => setCoins([])); }, []);
  const live = (coins ?? []).filter((c) => c.market); const ready = (coins ?? []).filter((c) => stageOf(c).key === "ready").sort((a, b) => (b.vol24 ?? 0) - (a.vol24 ?? 0));
  const rows = [...live, ...ready];
  return (
    <div className="wrap">
      <h1 className="ph">Perp markets</h1>
      <p className="psub">Every coin with a market, followed by the coins that are deep enough to get one next. Open a coin to see its chart, the order ticket and how close it is to opening.</p>
      <div className="panel" style={{ overflowX: "auto" }}>
        <table className="t"><thead><tr><th>Coin</th><th>Price</th><th>1h</th><th>24h</th><th>Pool depth</th><th>Volume 24h</th><th>Stage</th></tr></thead>
          <tbody>{coins == null ? <tr><td colSpan={7} className="muted">Loading</td></tr> : rows.length === 0 ? <tr><td colSpan={7} className="muted">No coins ready right now.</td></tr> : rows.map((c) => { const st = stageOf(c); return (
            <tr key={c.mint}><td><Link to={"/trade/" + c.mint} className="row" ><span className="row" style={{ gap: 10, justifyContent: "flex-start" }}><Avatar src={c.image} sym={c.symbol} /><span><b>{c.symbol}</b><div className="muted" style={{ fontSize: 12 }}>{c.name}</div></span></span></Link></td>
              <td>{price(c.priceUsd)}</td><td className={cls(c.change1h)}>{pct(c.change1h)}</td><td className={cls(c.change24h)}>{pct(c.change24h)}</td><td>{usd(c.liquidityUsd, 1)}</td><td>{usd(c.vol24, 1)}</td><td><span className={st.chip}>{st.label}</span></td></tr>); })}</tbody></table>
      </div>
    </div>
  );
}

export default function Trade({ mint }: { mint: string }) {
  const [coin, setCoin] = useState<CoinDetail | null>(null); const [err, setErr] = useState(""); const [tab, setTab] = useState("pos");
  const markets = useRegistry(); const acct = useAccount(); const { publicKey } = useWallet(); const { open: openWallet } = useConnect();
  const entry = useMemo(() => (markets ?? []).find((m) => m.mint === mint) ?? null, [markets, mint]);
  useEffect(() => { if (!mint) return; let on = true; setCoin(null); setErr("");
    const load = () => getCoin(mint).then((c) => on && setCoin(c)).catch((e) => on && setErr(e.message)); load(); const iv = setInterval(load, 20000); return () => { on = false; clearInterval(iv); }; }, [mint]);
  const liqPreview = useMemo(() => coin?.priceUsd ? liqPrice(coin.priceUsd, 5, true) : null, [coin?.priceUsd]);
  if (!mint) return <MarketList />;
  if (err) return <div className="wrap"><Link to="/trade" className="crumb">← All perp markets</Link><div className="panel empty">{err}</div></div>;
  if (!coin) return <div className="wrap"><div className="skel" style={{ height: 84 }} /><div className="tgrid"><div className="skel" style={{ height: 480 }} /><div className="skel" style={{ height: 480 }} /></div></div>;
  const st = stageOf(coin);
  return (
    <div className="wrap">
      <Link to="/trade" className="crumb">← All perp markets</Link>
      <div className="panel mhead">
        <Avatar src={coin.image} sym={coin.symbol} />
        <div><div className="row" style={{ gap: 10 }}><b style={{ fontSize: 17 }}>{(coin.symbol || "").toUpperCase()}-PERP</b><span className={st.chip}>{st.label}</span></div>
          <div className="sub mono muted" style={{ fontSize: 11, marginTop: 3 }}>{coin.name} · {short(coin.mint)}{coin.createdAt ? " · " + age(coin.createdAt) : ""}</div></div>
        <div><div className="px">{price(coin.priceUsd)}</div><div className={"mono " + cls(coin.change1h)} style={{ fontSize: 11.5 }}>{pct(coin.change1h)} 1h</div></div>
        <div className="mstats">
          <div><div className="lbl">Market cap</div><div className="v">{usd(coin.mcapUsd, 1)}</div></div>
          <div><div className="lbl">Pool depth</div><div className="v">{usd(coin.liquidityUsd, 1)}</div></div>
          <div><div className="lbl">Vol 24h</div><div className="v">{usd(coin.vol24, 1)}</div></div>
          <div><div className="lbl">OI long / short</div><div className="v">{tradable(entry) ? (capsOf(entry).oiCapUsd ? "cap " + usd(capsOf(entry).oiCapUsd!, 0) + " / side" : "—") : "0 / 0"}</div></div>
          <div><div className="lbl">Funding / 8h</div><div className="v">{coin.market ? "—" : "0.000%"}</div></div>
          <div><div className="lbl">Max leverage</div><div className="v">{tradable(entry) ? capsOf(entry).maxLev + "x" : "up to 10x"}</div></div>
        </div>
      </div>
      <div className="tgrid">
        <div>
          <Chart pool={coin.pool} liq={null} entry={null} />
          <div className="panel" style={{ marginTop: 14 }}>
            <div className="tabsline">{[["pos", "My positions"], ["about", "About this coin"]].map(([k, l]) => <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>)}</div>
            {tab === "pos" ? (!tradable(entry) ? <div className="empty">Market opening soon. Positions show here once {(coin.symbol || "this coin").toUpperCase()}-PERP opens.</div>
                : !publicKey ? <div className="empty"><button className="btn pri" onClick={openWallet}>Connect wallet</button></div>
                : <PositionsTable acct={acct} markets={markets ?? []} only={entry!.market} />)
              : <div className="prose"><p>{coin.description || "No description on pump.fun."}</p><p className="muted">Contract <span className="addr">{coin.mint}</span>{coin.pool ? <> · Pool on {coin.poolDex} <span className="addr">{short(coin.pool, 6)}</span></> : null}</p>
                <p>At 5x, a long from here would be liquidated near {price(liqPreview)}.</p></div>}
          </div>
        </div>
        <div><Ticket coin={coin} entry={entry} acct={acct} />{tradable(entry) && publicKey && <div style={{ marginTop: 14 }}><CollateralBox acct={acct} /></div>}<Road coin={coin} live={tradable(entry)} /></div>
      </div>
    </div>
  );
}
