import type { CoinGeckoClient } from "../ingest/client";
import type { PoolFees } from "./fees";
import type { SavedStore } from "./store";

/** Everything the server's work reads from outside. Tests pass a client that answers from fixtures. */
export interface ServerDeps {
  readonly api: Pick<CoinGeckoClient, "get" | "credits">;
  readonly store: SavedStore;
  /** Each pool's fee, read from the pool's own program on Solana. */
  readonly fees: PoolFees;
  /** Unix ms. */
  readonly now: () => number;
  /** Where the web app is served, with no trailing slash. Links a model hands a trader start here. */
  readonly publicUrl: string;
}
