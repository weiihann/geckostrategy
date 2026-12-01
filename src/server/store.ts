import { Database } from "bun:sqlite";
import type { Result, Run, RunStore } from "../core/types";
import { ResultSchema, RunSchema } from "./schemas";

interface RunRow {
  id: string;
  json: string;
  unlocked: number;
  memo_signature: string | null;
}

interface ResultRow {
  json: string;
}

/**
 * Runs and results live in SQLite next to the page cache. The engine writes complete results, and the
 * holdout inside one stays hidden until a Solana memo commits the spec hash.
 */
export function openRunStore(dbPath: string): RunStore {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id              TEXT PRIMARY KEY,
      spec_hash       TEXT NOT NULL,
      lineage_id      TEXT,
      json            TEXT NOT NULL,
      unlocked        INTEGER NOT NULL DEFAULT 0,
      memo_signature  TEXT
    );
    CREATE TABLE IF NOT EXISTS results (
      run_id  TEXT PRIMARY KEY,
      json    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runs_lineage ON runs (lineage_id);
    CREATE INDEX IF NOT EXISTS runs_created ON runs (json);
  `);
  const getRow = db.prepare<RunRow, [string]>("SELECT json, unlocked, memo_signature FROM runs WHERE id = ?");
  const listRows = db.prepare<RunRow, [number]>("SELECT json FROM runs ORDER BY rowid DESC LIMIT ?");
  const insertRun = db.prepare("INSERT OR REPLACE INTO runs (id, spec_hash, lineage_id, json, unlocked) VALUES (?, ?, ?, ?, COALESCE((SELECT unlocked FROM runs WHERE id = ?), 0))");
  const setResult = db.prepare("INSERT OR REPLACE INTO results (run_id, json) VALUES (?, ?)");
  const getResultRow = db.prepare<ResultRow, [string]>("SELECT json FROM results WHERE run_id = ?");
  const setUnlocked = db.prepare("UPDATE runs SET unlocked = 1, memo_signature = ? WHERE id = ?");
  const countLineage = db.prepare<{ n: number }, [string]>("SELECT count(DISTINCT spec_hash) AS n FROM runs WHERE lineage_id = ?");

  const parseRun = (row: RunRow): Run => RunSchema.parse(JSON.parse(row.json));

  return {
    get(id) {
      const row = getRow.get(id);
      return row === null || row === undefined ? null : parseRun(row);
    },
    list(limit) {
      return listRows.all(limit).map(parseRun);
    },
    put(run) {
      insertRun.run(run.id, run.spec_hash, run.lineage_id, JSON.stringify(run), run.id);
    },
    result(id) {
      const row = getRow.get(id);
      const resultRow = getResultRow.get(id);
      if (row === null || row === undefined || resultRow === null || resultRow === undefined) return null;
      const result = ResultSchema.parse(JSON.parse(resultRow.json));
      if (row.unlocked === 1) {
        return { ...result, holdout: { ...result.holdout, locked: false, memo_signature: row.memo_signature } };
      }
      return { ...result, holdout: { ...result.holdout, holdout: null, locked: true, memo_signature: null } };
    },
    putResult(result) {
      setResult.run(result.run_id, JSON.stringify(result));
    },
    countLineage(lineageId) {
      return countLineage.get(lineageId)?.n ?? 0;
    },
    unlock(id, memoSignature) {
      setUnlocked.run(memoSignature, id);
    },
  };
}
