import { PROGRAM, DEX, MATCHER } from "../protocol";
const steps = [
  ["01", "Pick a coin", "Every coin on Discover was born on pump.fun. Once it graduates and its pool is deep enough, it can get a perp market."],
  ["02", "Pick a side and leverage", "Long if you think it goes up, short if you think it goes down. Choose 1x up to the market's own max: 3x on the first soft-launch market, up to 10x on deeper markets. Your margin is in USDC."],
  ["03", "Sign it yourself", "Flipside builds the transaction and your wallet signs it. We never hold your funds or keys."],
  ["04", "LPs take the other side", "Each coin has a USDC pool. When traders lose, the pool earns. When traders win, the pool pays."],
  ["05", "A guarded price", "A keeper reads the coin's own pump.fun pool and posts a 5-minute average on chain. The program only lets the price move in small steps."],
  ["06", "Liquidations are open", "If a position's margin falls below the market's maintenance level (20% on the 3x launch market, 6% on 10x markets), anyone can liquidate it and take a reward. No admin needed."],
];
export default function How() {
  return (
    <div className="wrap">
      <h1 className="ph">How it works</h1>
      <p className="psub">Flipside is a trading screen for perpetual futures on pump.fun coins. The positions, margin and LP pools all live in Percolator, a perps program on Solana written by Anatoly Yakovenko.</p>
      <div className="cols3">{steps.map(([n, h, p]) => <div key={n} className="panel howstep"><div className="n">{n}</div><h4>{h}</h4><p>{p}</p></div>)}</div>
      <div className="two" style={{ marginTop: 14 }}>
        <div className="panel prose">
          <h3>What a perp is</h3><p>A perpetual future tracks a coin's price without you buying the coin. With 5x leverage, a 10% move in the coin is about a 50% move on your margin, either way.</p>
          <h3>Where the price comes from</h3><p>From the coin's own PumpSwap pool, read straight from chain and averaged over five minutes. A one-block pump barely moves the average, and the program caps how far the price can jump per update.</p>
          <h3>Who pays winners</h3><p>The coin's LP pool. Limits on open interest and position size scale with that pool, so a market can never promise more than its pool can cover.</p>
          <h3>The risks, plainly</h3>
          <p>Percolator is formally verified: its maths has 444 machine-checked proofs, and its code can no longer be upgraded. It has not had an independent security audit. Earlier Percolator test markets were drained by bugs before this version.</p>
          <p><b>Soft launch.</b> Each market starts small on purpose: 3x max, a per-trade cap of about $14 to $17, and open interest capped at about $57 to $70 per side. Caps rise only as the LP pool grows. </p><p>Memecoins move hard. Leverage can liquidate you in minutes. The price keeper is run by Flipside. If it stops, the market fails safe: new risk is blocked and closing stays open. USDC can be frozen by its issuer.</p>
        </div>
        <div className="panel prose">
          <h3>Addresses</h3>
          <p className="lbl">Percolator program</p><p className="addr">{PROGRAM}</p>
          <p className="lbl">USDC exchange</p><p className="addr">{DEX}</p>
          <p className="lbl">LP matcher (PropAMM)</p><p className="addr">{MATCHER}</p><p className="lbl">Price feed</p><p className="muted">Each market's keeper posts the pool price straight to the core, which caps every update at a 1% move.</p>
          
          <p className="muted" style={{ fontSize: 12 }}>Flipside is independent and is not affiliated with pump.fun, Solana Labs or Anatoly Yakovenko.</p>
        </div>
      </div>
    </div>
  );
}
