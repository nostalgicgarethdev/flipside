import { useEffect, useState, type ReactNode } from "react";
import { Mark } from "./Mark";
import { ConnectButton } from "./wallet";
import { isMint } from "./lib/fmt";
import Discover from "./pages/Discover";
import Trade from "./pages/Trade";
import Earn from "./pages/Earn";
import Positions from "./pages/Positions";
import How from "./pages/How";
import { LiveBar } from "./live";

export function nav(to: string) { if (location.pathname + location.search === to) return; history.pushState({}, "", to); dispatchEvent(new PopStateEvent("popstate")); scrollTo({ top: 0 }); }
export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return <a href={to} className={className} onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); nav(to); }}>{children}</a>;
}
function usePath() { const [p, set] = useState(location.pathname); useEffect(() => { const f = () => set(location.pathname); addEventListener("popstate", f); return () => removeEventListener("popstate", f); }, []); return p; }
const TABS = [["/discover", "Discover"], ["/trade", "Trade"], ["/earn", "Earn"], ["/positions", "Positions"], ["/how", "How it works"]] as const;

export const FLIPSIDE_CA: string = "9A1ocGbmLRVpMj7ZyciNCopdqSA2TMzefy1uHdUUpump";
function CaStrip() {
  const [done, setDone] = useState(false);
  const copy = () => { navigator.clipboard?.writeText(FLIPSIDE_CA).then(() => { setDone(true); setTimeout(() => setDone(false), 1600); }).catch(() => {}); };
  return (
    <div className="castrip">
      <span className="lbl">$FLIPSIDE CA</span>
      <code className="mono" title={FLIPSIDE_CA}>{FLIPSIDE_CA}</code>
      <button type="button" className="btn" onClick={copy}>{done ? "Copied" : "Copy"}</button>
      <a className="btn" href={"https://pump.fun/coin/" + FLIPSIDE_CA} target="_blank" rel="noreferrer">pump.fun</a>
      <Link to={"/trade/" + FLIPSIDE_CA} className="btn pri">Trade FLIPSIDE-PERP</Link>
    </div>
  );
}

export default function App() {
  const path = usePath();
  const seg = "/" + (path.split("/")[1] || "discover");
  const [q, setQ] = useState("");
  useEffect(() => { const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); document.getElementById("gsearch")?.focus(); } }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, []);
  let page: ReactNode;
  if (seg === "/trade") page = <Trade mint={path.split("/")[2] ?? ""} />;
  else if (seg === "/earn") page = <Earn />;
  else if (seg === "/positions") page = <Positions />;
  else if (seg === "/how") page = <How />;
  else page = <Discover />;
  return (
    <>
      <div className="netbar"><b>Solana mainnet</b> · Runs on Percolator, an unaudited, formally verified perps engine. Leverage can wipe out your margin. <b>Soft launch</b>: perps are live on a small set of coins, up to 3x with capped trades. Every other coin shows “opening soon”.</div>
      <LiveBar />
      {FLIPSIDE_CA && <CaStrip />}
      <header className="hdr">
        <div className="hdr-in">
          <Link to="/discover" className="brand"><Mark />Flipside<span className="chip iris">Beta</span></Link>
          <nav className="tabs" aria-label="Sections">
            {TABS.map(([to, label]) => <Link key={to} to={to} className={"tab" + (seg === to ? " on" : "")}>{label}</Link>)}
          </nav>
          <div className="hdr-r">
            <form className="search" onSubmit={(e) => { e.preventDefault(); const v = q.trim(); if (isMint(v)) { nav("/trade/" + v); setQ(""); } else nav("/discover?q=" + encodeURIComponent(v)); }}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="7" cy="7" r="5" /><path d="M11 11l4 4" /></svg>
              <input id="gsearch" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search or paste a CA" aria-label="Search coins" />
              <kbd>⌘K</kbd>
            </form>
            <ConnectButton />
          </div>
        </div>
      </header>
      <main key={seg} className="fadein">{page}</main>
      <footer className="foot">
        <div className="foot-in">
          <div className="row" style={{ gap: 10 }}><Mark size={18} /><span>Flipside. Long or short pump.fun coins. Soft launch: up to 3x.</span></div>
          <nav>{TABS.map(([to, label]) => <Link key={to} to={to}>{label}</Link>)}</nav>
          {FLIPSIDE_CA && <div className="foot-ca"><span className="lbl">$FLIPSIDE CA</span> <a className="mono" href={"https://pump.fun/coin/" + FLIPSIDE_CA} target="_blank" rel="noreferrer">{FLIPSIDE_CA}</a></div>}
          <div style={{ maxWidth: 520 }}>Leveraged memecoin positions can be liquidated fast. Only use money you can afford to lose. Not available where perpetuals are restricted. Not financial advice.</div>
        </div>
      </footer>
    </>
  );
}
