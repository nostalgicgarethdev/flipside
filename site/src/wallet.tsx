import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { ConnectionProvider, WalletProvider, useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { short } from "./lib/fmt";

const Ctx = createContext<{ open: () => void }>({ open: () => {} });
export const useConnect = () => useContext(Ctx);
export const RPC = typeof location !== "undefined" ? location.origin + "/api/rpc" : "";
const INSTALL = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
  { name: "Backpack", url: "https://backpack.app/downloads" },
  { name: "Jupiter", url: "https://jup.ag/mobile" },
];

export function Wallets({ children }: { children: ReactNode }) {
  const wallets = useMemo(() => [new PhantomWalletAdapter(), new SolflareWalletAdapter()], []);
  return (
    <ConnectionProvider endpoint={RPC} config={{ commitment: "confirmed", wsEndpoint: "wss://invalid.localhost" }}>
      <WalletProvider wallets={wallets} autoConnect>
        <Picker>{children}</Picker>
      </WalletProvider>
    </ConnectionProvider>
  );
}

function Picker({ children }: { children: ReactNode }) {
  const [show, setShow] = useState(false);
  const { wallets, select, connect } = useWallet();
  const [err, setErr] = useState("");
  const seen = new Set<string>();
  const list = wallets.filter((w) => { const k = w.adapter.name; if (seen.has(k)) return false; seen.add(k); return true; })
    .filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable)
    .sort((a, b) => Number(b.readyState === WalletReadyState.Installed) - Number(a.readyState === WalletReadyState.Installed));
  const missing = INSTALL.filter((i) => !list.some((w) => w.adapter.name.toLowerCase().includes(i.name.toLowerCase())));
  async function pick(name: any) {
    setErr("");
    try { select(name); setShow(false); setTimeout(() => connect().catch(() => {}), 50); } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  return (
    <Ctx.Provider value={{ open: () => setShow(true) }}>
      {children}
      {show && (
        <div className="scrim" onClick={() => setShow(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Connect wallet">
            <div className="panel-h"><b>Connect wallet</b><button className="btn ghost" onClick={() => setShow(false)}>Close</button></div>
            <div className="wl">
              {list.filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable).map((w) => (
                <button key={w.adapter.name} onClick={() => pick(w.adapter.name)}>
                  <img src={w.adapter.icon} alt="" />{w.adapter.name}
                  <span className="r lbl">{w.readyState === WalletReadyState.Installed ? "Detected" : ""}</span>
                </button>
              ))}
              {missing.map((m) => (
                <a key={m.name} href={m.url} target="_blank" rel="noreferrer"><button tabIndex={-1}><span className="av" style={{ width: 28, height: 28 }}>{m.name[0]}</span>{m.name}<span className="r lbl">Get</span></button></a>
              ))}
            </div>
            <div style={{ padding: "12px 16px", fontSize: 12 }} className="muted">{err || "Flipside never holds your funds. Every action is a transaction you sign in your own wallet."}</div>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}

export function ConnectButton() {
  const { publicKey, disconnect, wallet } = useWallet();
  const { open } = useConnect();
  if (publicKey) return <button className="btn" onClick={() => disconnect()} title={"Disconnect " + (wallet?.adapter.name ?? "")}>{wallet && <img src={wallet.adapter.icon} width={16} height={16} alt="" />}{short(publicKey.toBase58())}</button>;
  return <button className="btn pri" onClick={open}>Connect</button>;
}
