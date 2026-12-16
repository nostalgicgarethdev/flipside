import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { PROGRAM, DEX, type MarketEntry } from "../protocol";
import { useConnect } from "../wallet";
import { Link } from "../App";
import { conn, fc, fromE6, toE6, useSend, usdcBalance, MIN_USD } from "../lib/chain";
import { useRegistry, TxNote } from "./Account";
import { usd } from "../lib/fmt";

type Row = { m: MarketEntry; st: fc.MarketState | null; mine: Awaited<ReturnType<typeof fc.readInsuranceShares>> | null };

export default function Earn() {
  const markets = useRegistry();
  const { publicKey } = useWallet(); const { open } = useConnect(); const { run, busy, msg } = useSend();
  const [rows, setRows] = useState<Row[] | null>(null); const [sel, setSel] = useState<string>(""); const [mode, setMode] = useState<"dep" | "wd">("dep");
  const [amt, setAmt] = useState(""); const [bal, setBal] = useState(0); const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!markets) return; let on = true;
    Promise.all(markets.map(async (m): Promise<Row> => {
      const mk = new PublicKey(m.market!);
      const st = await fc.readMarket(conn, mk).catch(() => null);
      const mine = publicKey && st ? await fc.readInsuranceShares(conn, mk, publicKey).catch(() => null) : null;
      return { m, st, mine };
    })).then((r) => { if (on) { setRows(r); if (!sel && r[0]) setSel(r[0].m.market!); } });
    if (publicKey) usdcBalance(publicKey).then(setBal);
    return () => { on = false; };
  }, [markets, publicKey?.toBase58(), tick]);
  const row = rows?.find((r) => r.m.market === sel) ?? null;
  const a = Number(amt) || 0; const mineVal = fromE6(row?.mine?.valueE6);
  const err = !a ? "" : mode === "dep" ? (a < MIN_USD ? "Minimum LP deposit is $" + MIN_USD + "." : a > bal ? "Your wallet has " + usd(bal) + " USDC." : "") : (a > mineVal + 1e-6 ? "Your share is worth " + usd(mineVal) + "." : "");
  const go = () => {
    if (!row) return; const mk = new PublicKey(row.m.market!);
    if (mode === "dep") run("LP deposit", async (o) => { const r = await fc.depositInsuranceBundle(conn, o, mk, toE6(a)); return r.tx; }).then(() => { setAmt(""); setTick((x) => x + 1); });
    else { const mine = row.mine!; const burn = a >= mineVal - 1e-6 ? mine.shares : (mine.shares * toE6(a)) / (mine.valueE6 || 1n);
      (async () => {
        // A liquidation can leave the LP with a wiped leg that blocks insurance withdrawals (error 118). Clear it first if so.
        if (publicKey && row.m.lpPortfolio) {
          const w = await fc.withdrawInsuranceBundle(conn, publicKey, mk, mine.receipt!, burn).catch(() => null);
          const sim = w ? await conn.simulateTransaction(w.tx).catch(() => null) : null;
          if (sim && JSON.stringify(sim.value.err ?? "").includes("118")) await run("Clear settled leg", (o) => fc.clearDeadLegTx(conn, o, mk, new PublicKey(row.m.lpPortfolio!)));
        }
        await run("LP withdraw", (o) => fc.withdrawInsuranceBundle(conn, o, mk, mine.receipt!, burn)); setAmt(""); setTick((x) => x + 1);
      })(); }
  };
  const none = rows != null && rows.length === 0;
  return (
    <div className="wrap">
      <h1 className="ph">Earn</h1>
      <p className="psub">Back the other side of the trade. Each coin's market has its own USDC pool. Your deposit mints shares in that pool. Fees and liquidation penalties flow in and it covers losses the market can't collect, so it can go down as well as up.</p>
      <div className="two">
        <div className="panel" style={{ overflowX: "auto" }}>
          <div className="panel-h"><b>LP pools</b><span className="lbl">USDC · one pool per coin</span></div>
          <table className="t"><thead><tr><th>Market</th><th>Pool size</th><th>Your share</th><th>OI long / short</th><th>Fee</th><th></th></tr></thead>
            <tbody>{rows == null ? <tr><td colSpan={6} className="muted">Loading</td></tr> : none ? <tr><td colSpan={6}><div className="empty" style={{ padding: "26px 0" }}>Pools opening soon. The first markets open once their price feed is running and their pool is seeded.<br /><Link to="/trade" className="btn">See coins opening soon</Link></div></td></tr>
              : rows.map((r) => <tr key={r.m.market} className={r.m.market === sel ? "sel" : ""} onClick={() => setSel(r.m.market!)} style={{ cursor: "pointer" }}><td><b>{r.m.symbol.toUpperCase()}-PERP</b></td><td>{r.st ? usd(fromE6(r.st.insurance)) : "-"}</td><td>{r.mine ? usd(fromE6(r.mine.valueE6)) : "-"}</td>
                <td>{r.st ? usd(fromE6(r.st.oiLongNotionalE6), 1) + " / " + usd(fromE6(r.st.oiShortNotionalE6), 1) : "-"}</td><td>{r.st ? (Number(r.st.tradeFeeBps) / 100).toFixed(2) + "%" : "-"}</td><td><button className={"btn" + (r.m.market === sel ? " pri" : "")}>{r.m.market === sel ? "Selected" : "Select"}</button></td></tr>)}</tbody></table>
        </div>
        <div className="panel">
          <div className="tabsline"><button className={mode === "dep" ? "on" : ""} onClick={() => setMode("dep")}>Deposit</button><button className={mode === "wd" ? "on" : ""} onClick={() => setMode("wd")}>Withdraw</button></div>
          <div className="tk" style={{ paddingTop: 12 }}>
            <div className="inbox"><div className="row"><span className="lbl">{row ? row.m.symbol.toUpperCase() + " pool" : "Amount"}</span><span className="lbl">USDC · min ${MIN_USD}</span></div><input inputMode="decimal" placeholder="0.00" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ""))} aria-label="Amount in USDC" /></div>
            <div className="sum">
              <div className="row"><span>You receive</span><span>{mode === "dep" ? "Pool shares" : "USDC, pro rata"}</span></div>
              <div className="row"><span>Your share now</span><span>{usd(mineVal)}</span></div>
              <div className="row"><span>Earns</span><span>Fees, liquidation penalties</span></div>
              <div className="row"><span>Withdraw</span><span>Pro rata, short cooldown</span></div>
            </div>
            {none ? <div className="soon"><div className="row" style={{ justifyContent: "flex-start", gap: 10 }}><span className="chip iris">Opening soon</span><b>LP pools opening soon</b></div><p>Deposits open with the first market.</p></div>
              : !publicKey ? <button className="go btn pri" onClick={open}>Connect wallet</button>
              : <button className="go btn pri" disabled={!row || !a || !!err || !!busy || (mode === "wd" && !row?.mine?.receipt)} onClick={go}>{busy ? "Confirm in wallet..." : mode === "dep" ? "Deposit USDC" : "Withdraw USDC"}</button>}
            {err && <div className="txnote bad">{err}</div>}
            <TxNote msg={msg} />
          </div>
        </div>
      </div>
      <div className="cols3" style={{ marginTop: 14 }}>
        <div className="panel howstep"><div className="n">01</div><h4>Shares, not promises</h4><p>Deposits mint shares of one coin's pool. Your claim is your share of whatever the pool holds when you withdraw.</p></div>
        <div className="panel howstep"><div className="n">02</div><h4>Isolated per coin</h4><p>A blow-up on one coin can't touch another coin's pool. Each market's limits scale with the size of its own pool.</p></div>
        <div className="panel howstep"><div className="n">03</div><h4>Anti-sniping cooldown</h4><p>While positions are open, withdrawals wait a short cooldown so nobody can jump in just to grab one fee.</p></div>
      </div>
      <p className="muted" style={{ fontSize: 12, marginTop: 16 }}>Program <span className="addr">{PROGRAM}</span> · DEX <span className="addr">{DEX}</span></p>
    </div>
  );
}
