import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { useConnect } from "../wallet";
import { Link } from "../App";
import { conn, fc, fromE6 } from "../lib/chain";
import { useAccount, useRegistry, PositionsTable, CollateralBox } from "./Account";
import { usd } from "../lib/fmt";

export default function Positions() {
  const { publicKey } = useWallet(); const { open } = useConnect();
  const acct = useAccount(); const markets = useRegistry();
  const [tab, setTab] = useState("pos");
  const [lp, setLp] = useState<{ sym: string; value: number; shares: bigint }[] | null>(null);
  useEffect(() => {
    if (!publicKey || !markets) { setLp(null); return; }
    Promise.all(markets.map(async (m) => { const r = await fc.readInsuranceShares(conn, new PublicKey(m.market!), publicKey).catch(() => null); return r && r.shares > 0n ? { sym: m.symbol, value: fromE6(r.valueE6), shares: r.shares } : null; }))
      .then((x) => setLp(x.filter(Boolean) as any));
  }, [publicKey?.toBase58(), markets]);
  const eq = fromE6(acct.pos?.equity);
  return (
    <div className="wrap">
      <h1 className="ph">Positions</h1>
      <p className="psub">Your open positions, margin and LP shares across every Flipside market. All of it is read straight from your account on chain.</p>
      {!publicKey ? <div className="panel empty">Connect a wallet to see your positions.<br /><button className="btn pri" style={{ marginTop: 12 }} onClick={open}>Connect wallet</button></div> : (
        <>
          <div className="kv" style={{ marginBottom: 14 }}>
            <div className="panel"><div className="lbl">Account equity</div><div className="v">{usd(eq)}</div></div>
            <div className="panel"><div className="lbl">Free margin</div><div className="v">{usd(fromE6(acct.pos?.capital))}</div></div>
            <div className="panel"><div className="lbl">Margin in use</div><div className="v">{usd(fromE6(acct.pos?.totalLockedMm))}</div></div>
            <div className="panel"><div className="lbl">Wallet USDC</div><div className="v">{usd(acct.usdc)}</div></div>
          </div>
          <div className="two">
            <div className="panel" style={{ overflowX: "auto" }}>
              <div className="tabsline"><button className={tab === "pos" ? "on" : ""} onClick={() => setTab("pos")}>Open positions</button><button className={tab === "lp" ? "on" : ""} onClick={() => setTab("lp")}>LP shares</button></div>
              {tab === "pos" ? (markets && markets.length === 0 && !acct.pos?.positions.length ? <div className="empty">Markets opening soon. Your positions will show here. <Link to="/trade" className="btn" >See markets</Link></div> : <PositionsTable acct={acct} markets={markets ?? []} />)
                : <table className="t"><thead><tr><th>Pool</th><th>Shares</th><th>Value</th><th></th></tr></thead><tbody>{lp == null ? <tr><td colSpan={4} className="muted">Loading</td></tr> : lp.length === 0 ? <tr><td colSpan={4} className="muted">No LP shares yet.</td></tr> : lp.map((x) => <tr key={x.sym}><td><b>{x.sym.toUpperCase()}</b></td><td className="mono">{x.shares.toString()}</td><td>{usd(x.value)}</td><td><Link to="/earn" className="btn">Manage</Link></td></tr>)}</tbody></table>}
            </div>
            <CollateralBox acct={acct} />
          </div>
        </>
      )}
    </div>
  );
}
