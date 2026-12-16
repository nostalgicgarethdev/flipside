declare const process: { env: Record<string, string | undefined> };
// Server-side Solana RPC relay. Keeps the provider key off the client and only passes through the calls the app needs.
const ALLOW = new Set(["getAccountInfo","getMultipleAccounts","getLatestBlockhash","sendTransaction","simulateTransaction","getSignatureStatuses","getBalance","getTokenAccountBalance","getTokenAccountsByOwner","getMinimumBalanceForRentExemption","getSlot","getEpochInfo","getFeeForMessage","getProgramAccounts","getRecentPrioritizationFees","getBlockHeight","isBlockhashValid","getVersion","getGenesisHash"]);
const PROGRAMS = new Set(["EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB","7kgJ3z25dW3kvWKb7eh97Z2YrGBcEzLxiBjNjZoqN5Ai"]);
export default async function handler(req: any, res: any) {
  if (req.method !== "POST") { res.status(405).send("POST only"); return; }
  const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  const calls = Array.isArray(body) ? body : [body];
  for (const c of calls) {
    if (!c || !ALLOW.has(c.method)) { res.status(403).json({ jsonrpc: "2.0", id: c?.id ?? null, error: { code: -32601, message: "method not allowed" } }); return; }
    if (c.method === "getProgramAccounts" && !PROGRAMS.has(c.params?.[0])) { res.status(403).json({ jsonrpc: "2.0", id: c.id, error: { code: -32601, message: "program not allowed" } }); return; }
  }
  const url = process.env.HELIUS_RPC_URL || process.env.MAINNET_RPC;
  if (!url) { res.status(500).json({ error: "rpc not configured" }); return; }
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  res.setHeader("content-type", "application/json"); res.setHeader("cache-control", "no-store");
  res.status(r.status).send(await r.text());
}
