/**
 * Cluster genesis-hash guards. The app must call assertCluster before any signing or send.
 */
import { Connection } from "@solana/web3.js";

export const GENESIS = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
} as const;

export async function assertDevnet(conn: Connection): Promise<void> {
  const g = await conn.getGenesisHash();
  if (g !== GENESIS.devnet) {
    const name = Object.entries(GENESIS).find(([, h]) => h === g)?.[0] ?? "unknown";
    throw new Error(`refusing to sign: RPC ${conn.rpcEndpoint} is ${name} (genesis ${g}), not devnet`);
  }
}

export type ClusterName = "devnet" | "mainnet-beta";
const GENESIS_BY_CLUSTER: Record<ClusterName, string> = { devnet: GENESIS.devnet, "mainnet-beta": GENESIS.mainnet };

export async function assertCluster(conn: Connection, expected: ClusterName): Promise<void> {
  const g = await conn.getGenesisHash();
  if (g !== GENESIS_BY_CLUSTER[expected]) {
    const name = Object.entries(GENESIS).find(([, h]) => h === g)?.[0] ?? "unknown";
    throw new Error(`cluster mismatch: configured for ${expected} but the RPC is ${name}`);
  }
}
export const assertMainnet = (conn: Connection) => assertCluster(conn, "mainnet-beta");
