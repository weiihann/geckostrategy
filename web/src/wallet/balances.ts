import { BalancesSchema, type Balances } from "../../../src/core/solana";
import { ProxyErrorSchema } from "../../../src/core/jupiter";

/** What the wallet holds on mainnet, read by the server so no RPC reaches the browser. Rejects with the server's reason when it cannot. */
export async function fetchBalances(address: string, send: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<Balances> {
  const res = await send(`/api/solana/balances?address=${encodeURIComponent(address)}`);
  const json: unknown = await res.json().catch(() => null);
  const balances = BalancesSchema.safeParse(json);
  if (res.ok && balances.success) return balances.data;
  const error = ProxyErrorSchema.safeParse(json);
  throw new Error(error.success ? error.data.message : `The server answered ${res.status}.`);
}
