import "./polyfill";
import { Buffer } from "buffer";
(globalThis as any).Buffer = Buffer;
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { Wallets } from "./wallet";
createRoot(document.getElementById("root")!).render(<Wallets><App /></Wallets>);
const s = document.getElementById("splash");
if (s) {
  const bar = s.querySelector("i") as HTMLElement | null; const n = s.querySelector(".sp-n");
  const t0 = performance.now(); const MIN = 1300;
  let v = 0, ready = false;
  const tick = () => {
    const target = ready && performance.now() - t0 >= MIN ? 100 : 90;
    v += Math.max(0.8, (target - v) * 0.18);
    if (v > target) v = target;
    if (bar) bar.style.width = v.toFixed(1) + "%";
    if (n) n.textContent = String(Math.round(v)).padStart(3, "0");
    if (v >= 99.5) { if (bar) bar.style.width = "100%"; if (n) n.textContent = "100"; setTimeout(() => s.classList.add("gone"), 120); setTimeout(() => s.remove(), 700); return; }
    requestAnimationFrame(tick);
  };
  const done = () => { ready = true; };
  if (document.readyState === "complete") done(); else window.addEventListener("load", done, { once: true });
  requestAnimationFrame(tick);
}
