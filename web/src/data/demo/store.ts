/**
 * Where finished runs wait for a reload. `getRun` reads from here, so `/?run=<id>&say=<sentence>` reopens the lab in
 * the same browser. The source takes the store as an argument, so tests run on memory and never touch localStorage.
 */
import { z } from "zod";
import type { RunResult } from "../../../../src/core/result";

export interface RunStore {
  get(id: string): RunResult | null;
  put(result: RunResult): void;
}

export function memoryStore(): RunStore {
  const runs = new Map<string, RunResult>();
  return {
    get: (id) => runs.get(id) ?? null,
    put: (result) => {
      runs.set(result.id, result);
    },
  };
}

const INDEX_KEY = "geckostrategy.demo.runs";
const entryKey = (id: string) => `${INDEX_KEY}.${id}`;
/** A run with 90 days of candles is about 300 KB of JSON, so the quota holds a few dozen. */
const MAX_RUNS = 24;
const Index = z.array(z.string());

const field = (object: object, key: string, type: string) => key in object && typeof Reflect.get(object, key) === type;

/** A stored run is this app's own JSON. This checks the top-level shape and nothing deeper. */
function isRunResult(value: unknown): value is RunResult {
  if (typeof value !== "object" || value === null) return false;
  return (
    field(value, "id", "string") &&
    field(value, "engine", "string") &&
    field(value, "strategy", "object") &&
    field(value, "token", "object") &&
    field(value, "period", "object") &&
    field(value, "candles", "object") &&
    field(value, "equity", "object") &&
    field(value, "trades", "object") &&
    field(value, "skips", "object") &&
    field(value, "metrics", "object") &&
    field(value, "notes", "object")
  );
}

function readIds(): string[] {
  try {
    return Index.parse(JSON.parse(localStorage.getItem(INDEX_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

function readEntry(id: string): RunResult | null {
  const text = localStorage.getItem(entryKey(id));
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return isRunResult(value) ? value : null;
  } catch {
    return null;
  }
}

/** localStorage, newest runs last. When the quota is hit the oldest runs make room. Falls back to memory per field when storage throws. */
export function browserStore(): RunStore {
  const session = new Map<string, RunResult>();
  return {
    get(id) {
      const hit = session.get(id);
      if (hit) return hit;
      try {
        const stored = readEntry(id);
        if (stored) session.set(id, stored);
        return stored;
      } catch {
        return null;
      }
    },
    put(result) {
      session.set(result.id, result);
      try {
        const ids = readIds()
          .filter((id) => id !== result.id)
          .concat(result.id);
        const entry = JSON.stringify(result);
        const drop = (): string | undefined => {
          const oldest = ids.shift();
          if (oldest !== undefined) {
            localStorage.removeItem(entryKey(oldest));
            session.delete(oldest);
          }
          return oldest;
        };
        while (ids.length > MAX_RUNS) drop();
        for (;;) {
          try {
            localStorage.setItem(entryKey(result.id), entry);
            localStorage.setItem(INDEX_KEY, JSON.stringify(ids));
            return;
          } catch {
            if (drop() === undefined) return;
          }
        }
      } catch {
        // Storage is unavailable here (private mode, a blocked origin). The run still lives for this page.
      }
    },
  };
}

/** localStorage in a browser, memory anywhere else. */
export function defaultStore(): RunStore {
  return typeof localStorage === "undefined" ? memoryStore() : browserStore();
}
