import { Database } from "bun:sqlite";

/** Finished runs, kept so a reload of `/?run=<id>&say=<sentence>` reopens the lab on the same result. */
export interface SavedStore {
  /** The run's JSON text as stored, or null. Callers parse it with zod. */
  get(id: string): string | null;
  /** Idempotent: the same id always holds the same run, so a second write replaces it with an equal one. */
  put(id: string, value: unknown): void;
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
  const select = db.prepare<{ body: string }, [string]>("SELECT body FROM saved WHERE kind = 'run' AND key = ?");
  const upsert = db.prepare("INSERT OR REPLACE INTO saved (kind, key, saved_at, body) VALUES ('run', ?, ?, ?)");
  return {
    get: (id) => select.get(id)?.body ?? null,
    put: (id, value) => {
      upsert.run(id, Date.now(), JSON.stringify(value));
    },
    close: () => db.close(),
  };
}
