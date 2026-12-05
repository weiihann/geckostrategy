import { Database } from "bun:sqlite";
import type { Script } from "../core/strategy";

/**
 * Finished runs, each under an id that hashes the work, so a reload of `/?run=<id>&say=<sentence>` reopens it. A run's
 * plan holds the script it ran, so a script reaches disk only inside a run that ran.
 *
 * A pool's fee is kept here too, under the pool's address with the slot it was read at. A program sets a pool's fee
 * when the pool is created, so one read serves the runs of a day; each stored run then keeps its own copy.
 */
export interface SavedStore {
  /** The run's JSON text as stored, or null. Callers parse it with zod. */
  get(id: string): string | null;
  /** Idempotent: the same id always holds the same run, so a second write replaces it with an equal one, or with the run that read the fee a silent Solana had left assumed. */
  put(id: string, run: unknown): void;
  /** A pool's fee as its JSON text, when it was read within `maxAgeMs`. Null otherwise. Callers parse it with zod. */
  fee(pool: string, maxAgeMs: number): string | null;
  putFee(pool: string, fee: unknown): void;
  close(): void;
}

const RUN = "run";
const FEE = "fee";

export function openSavedStore(path: string): SavedStore {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS saved (
      kind     TEXT    NOT NULL,
      key      TEXT    NOT NULL,
      saved_at INTEGER NOT NULL,
      body     TEXT    NOT NULL,
      PRIMARY KEY (kind, key)
    )
  `);
  const select = db.prepare<{ body: string }, [string, string]>("SELECT body FROM saved WHERE kind = ? AND key = ?");
  const upsert = db.prepare("INSERT OR REPLACE INTO saved (kind, key, saved_at, body) VALUES (?, ?, ?, ?)");
  const selectFee = db.prepare<{ body: string; saved_at: number }, [string, string]>("SELECT body, saved_at FROM saved WHERE kind = ? AND key = ?");
  return {
    get: (id) => select.get(RUN, id)?.body ?? null,
    put: (id, run) => {
      upsert.run(RUN, id, Date.now(), JSON.stringify(run));
    },
    fee: (pool, maxAgeMs) => {
      const hit = selectFee.get(FEE, pool);
      return hit === null || Date.now() - hit.saved_at > maxAgeMs ? null : hit.body;
    },
    putFee: (pool, fee) => {
      upsert.run(FEE, pool, Date.now(), JSON.stringify(fee));
    },
    close: () => db.close(),
  };
}

export interface HeldOptions {
  /** Scripts held at once; past it the oldest goes first. */
  readonly cap: number;
  /** How long a posted script stays runnable. */
  readonly ttlMs: number;
}

/** A script is posted right before its run, so half an hour is ample; a thousand of at most 32 KB each bound the memory. */
export const HELD_SCRIPTS: HeldOptions = { cap: 1_000, ttlMs: 30 * 60_000 };

/** Posted scripts, kept in this process's memory only: a restart forgets them, and the browser posts again. */
export interface HeldScripts {
  /** Holds the script under its id for `ttlMs` from now. Holding it again restarts its time. */
  hold(id: string, script: Script): void;
  /** The script, or null when it was never posted, expired, or was dropped for newer ones. */
  get(id: string): Script | null;
}

export function heldScripts(options: HeldOptions, now: () => number): HeldScripts {
  // Insertion order is expiry order, because holding a script again moves it to the end.
  const held = new Map<string, { readonly script: Script; readonly until: number }>();
  return {
    hold(id, script) {
      const at = now();
      held.delete(id);
      held.set(id, { script, until: at + options.ttlMs });
      for (const [key, entry] of held) {
        if (entry.until > at && held.size <= options.cap) break;
        held.delete(key);
      }
    },
    get(id) {
      const entry = held.get(id);
      if (entry === undefined) return null;
      if (entry.until > now()) return entry.script;
      held.delete(id);
      return null;
    },
  };
}
