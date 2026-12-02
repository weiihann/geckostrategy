import type { CoinGeckoClient } from "../ingest/client";
import type { SavedStore } from "./store";

/** Everything the server's work reads from outside. Tests pass a client that answers from fixtures. */
export interface ServerDeps {
  readonly api: Pick<CoinGeckoClient, "get" | "credits">;
  readonly store: SavedStore;
  /** The SQLite file the hourly recorder writes `recorded_pools` into. */
  readonly dbPath: string;
  /** Unix ms. */
  readonly now: () => number;
  /** Origin of share links, such as https://geckostrategy.fly.dev. */
  readonly publicUrl: string;
}
