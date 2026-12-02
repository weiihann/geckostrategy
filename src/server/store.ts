import { Database } from "bun:sqlite";

/** `run`: a finished run, so a reload of `/?run=<id>&say=<sentence>` reopens it. `script`: a script a run can name. */
export type SavedKind = "run" | "script";

/** Finished runs and posted scripts, each under an id that hashes what it holds. */
export interface SavedStore {
  /** The JSON text as stored, or null. Callers parse it with zod. */
  get(kind: SavedKind, id: string): string | null;
  /** Idempotent: the same id always holds the same value, so a second write replaces it with an equal one. */
  put(kind: SavedKind, id: string, value: unknown): void;
  close(): void;
}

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
  const select = db.prepare<{ body: string }, [SavedKind, string]>("SELECT body FROM saved WHERE kind = ? AND key = ?");
  const upsert = db.prepare("INSERT OR REPLACE INTO saved (kind, key, saved_at, body) VALUES (?, ?, ?, ?)");
  return {
    get: (kind, id) => select.get(kind, id)?.body ?? null,
    put: (kind, id, value) => {
      upsert.run(kind, id, Date.now(), JSON.stringify(value));
    },
    close: () => db.close(),
  };
}
