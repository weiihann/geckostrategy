import { Database } from "bun:sqlite";

/** What the server keeps: finished runs for share links, and each stress launch's data once its window has closed. */
export type SavedKind = "run" | "launch";

export interface SavedStore {
  /** The JSON text as stored, or null. Callers parse it with zod. */
  get(kind: SavedKind, key: string): string | null;
  /** Idempotent: the same key always holds the same work, so a second write replaces it with an equal one. */
  put(kind: SavedKind, key: string, value: unknown): void;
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
  const select = db.prepare<{ body: string }, [string, string]>("SELECT body FROM saved WHERE kind = ? AND key = ?");
  const upsert = db.prepare("INSERT OR REPLACE INTO saved (kind, key, saved_at, body) VALUES (?, ?, ?, ?)");
  return {
    get: (kind, key) => select.get(kind, key)?.body ?? null,
    put: (kind, key, value) => {
      upsert.run(kind, key, Date.now(), JSON.stringify(value));
    },
    close: () => db.close(),
  };
}
