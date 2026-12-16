import { useCallback, useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { conn, fc, fromE6, pxUsd, toE6, useSend, usdcBalance, MIN_USD, SLIPPAGE_BPS, tradable } from "../lib/chain";
import { getMarkets, type MarketEntry } from "../protocol";
import { usd, price } from "../lib/fmt";

export function useRegistry() {
  const [markets, setMarkets] = useState<MarketEntry[] | null>(null);
  useEffect(() => { getMarkets().then((d) => setMarkets(d.markets)).catch(() => setMarkets([])); }, []);
  return markets;
}

export type Account = { pos: fc.PositionsView | null; usdc: number; sol: number; loading: boolean; refresh: () => void };
export function useAccount(): Account {
  const { publicKey } = useWallet();
  const [pos, setPos] = useState<fc.PositionsView | null>(null); const [usdc, setUsdc] = useState(0); const [sol, setSol] = useState(0); const [loading, setLoading] = useState(false);
  const refresh = useCallback(() => {
    if (!publicKey) { setPos(null); setUsdc(0); setSol(0); return; }
    setLoading(true);
    Promise.all([fc.readPositions(conn, publicKey).catch(() => null), usdcBalance(publicKey), conn.getBalance(publicKey).catch(() => 0)])
      .then(([p, u, s]) => { setPos(p); setUsdc(u); setSol(s / 1e9); }).finally(() => setLoading(false));
  }, [publicKey?.toBase58()]);
  useEffect(() => { refresh(); const iv = setInterval(refresh, 20000); return () => clearInterval(iv); }, [refresh]);
  return { pos, usdc, sol, loading, refresh };
}

export function TxNote({ msg }: { msg: { ok: boolean; text: string; sig?: string } | null }) {
  if (!msg) return null;
  return <div className={"txnote " + (msg.ok ? "ok" : "bad")}>{msg.text}{msg.sig && <> <a href={"https://solscan.io/tx/" + msg.sig} target="_blank" rel="noreferrer">View</a></>}</div>;
}

export function PositionsTable({ acct, markets, only }: { acct: Account; markets: MarketEntry[]; only?: string }) {
  const { run, busy, msg } = useSend();
  const byAddr = new Map(markets.map((m) => [m.market, m]));
  const rows = (acct.pos?.positions ?? []).filter((p) => !only || p.market.toBase58() === only);
  const closeIt = (p: fc.PositionView) => {
    const m = byAddr.get(p.market.toBase58()); if (!m || !tradable(m)) return;
    run("Close", (o) => fc.closeFromUi(conn, o, m, { slippageBps: SLIPPAGE_BPS })).then(acct.refresh);
  };
  return (
    <>
      <table className="t"><thead><tr><th>Market</th><th>Side</th><th>Size</th><th>Entry</th><th>Mark</th><th>Liq. price</th><th>PnL</th><th></th></tr></thead>
        <tbody>{rows.length === 0 ? <tr><td colSpan={8} className="muted">{acct.loading ? "Loading" : "No open positions."}</td></tr> : rows.map((p) => { const m = byAddr.get(p.market.toBase58()); const pnl = fromE6(p.unrealizedPnl); return (
          <tr key={p.market.toBase58()}><td><b>{(m?.symbol ?? "#" + p.marketId).toUpperCase()}-PERP</b></td><td className={p.side === "long" ? "up" : "down"}>{p.side === "long" ? "Long" : "Short"}{p.leverageX100 ? " " + (Number(p.leverageX100) / 100).toFixed(1) + "x" : ""}</td>
            <td>{usd(fromE6(p.notionalE6))}</td><td>{price(p.entryPrice != null ? pxUsd(p.entryPrice, m) : null)}</td><td>{price(pxUsd(p.markPrice, m))}</td>
            <td className="down">{price(p.liquidationPrice != null ? pxUsd(p.liquidationPrice, m) : null)}</td><td className={pnl >= 0 ? "up" : "down"}>{(pnl >= 0 ? "+" : "") + usd(pnl)}</td>
            <td><button className="btn" disabled={!!busy || !m} onClick={() => closeIt(p)}>{busy ? "Closing" : "Close"}</button></td></tr>); })}</tbody></table>
      <div style={{ padding: "0 14px 12px" }}><TxNote msg={msg} /></div>
    </>
  );
}

export function CollateralBox({ acct }: { acct: Account }) {
  const { publicKey } = useWallet(); const { run, busy, msg } = useSend();
  const [mode, setMode] = useState<"dep" | "wd">("dep"); const [amt, setAmt] = useState("");
  const free = fromE6(acct.pos?.capital); const a = Number(amt) || 0;
  const err = !a ? "" : mode === "dep" ? (a < MIN_USD ? "Minimum deposit is $" + MIN_USD + "." : a > acct.usdc ? "Your wallet has " + usd(acct.usdc) + " USDC." : "") : (a > free ? "You have " + usd(free) + " free to withdraw." : "");
  const go = () => run(mode === "dep" ? "Deposit" : "Withdraw", (o) => mode === "dep" ? fc.depositCollateral(conn, o, toE6(a)) : fc.withdrawCollateral(conn, o, toE6(a))).then(() => { setAmt(""); acct.refresh(); });
  return (
    <div className="panel">
      <div className="tabsline"><button className={mode === "dep" ? "on" : ""} onClick={() => setMode("dep")}>Deposit</button><button className={mode === "wd" ? "on" : ""} onClick={() => setMode("wd")}>Withdraw</button></div>
      <div className="tk" style={{ paddingTop: 12 }}>
        <div className="sum" style={{ marginTop: 0 }}>
          <div className="row"><span>Trading account</span><span>{acct.pos?.portfolio ? "Open" : "Created on first deposit"}</span></div>
          <div className="row"><span>Free margin</span><span>{usd(free)}</span></div>
          <div className="row"><span>Wallet USDC</span><span>{usd(acct.usdc)}</span></div>
        </div>
        <div className="inbox" style={{ marginTop: 12 }}><div className="row"><span className="lbl">Amount</span><button className="lbl linkish" onClick={() => setAmt(String(mode === "dep" ? Math.floor(acct.usdc * 100) / 100 : Math.floor(free * 100) / 100))}>Max</button></div><input inputMode="decimal" placeholder="0.00" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ""))} aria-label="USDC amount" /></div>
        {err && <div className="txnote bad">{err}</div>}
        <button className="go btn pri" disabled={!publicKey || !a || !!err || !!busy} onClick={go}>{busy ? busy + "..." : mode === "dep" ? "Deposit USDC" : "Withdraw USDC"}</button>
        {!acct.pos?.portfolio && mode === "dep" && <div className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>Your first deposit also opens your trading account. It holds about 0.0028 SOL of rent, which you get back if the account is closed.</div>}
        <TxNote msg={msg} />
      </div>
    </div>
  );
}
export { PublicKey };
