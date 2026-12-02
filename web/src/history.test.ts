import { describe, expect, test } from "bun:test";
import {
  MAX_HISTORY,
  addHistoryEntry,
  deleteHistoryEntry,
  historyKey,
  parseHistory,
  readHistory,
  type HistoryEntry,
  type StorageLike,
} from "./history";

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function makeEntry(i: number, overrides?: Partial<HistoryEntry>): HistoryEntry {
  return {
    runId: `run-${i}`,
    say: `Buy WIF when it hits $${(0.1 + i * 0.01).toFixed(2)}`,
    symbol: "WIF",
    pnlPct: i - 5,
    holdPct: 12.5,
    at: 1_700_000_000_000 + i * 1_000,
    ...overrides,
  };
}

describe("history", () => {
  test("parses valid entries newest first and drops bad entries", () => {
    const raw = JSON.stringify([
      makeEntry(1, { at: 100 }),
      { runId: "", say: "empty id", symbol: "WIF", pnlPct: 1, holdPct: 0, at: 500 },
      { runId: "bad-nan", say: "Buy WIF", symbol: "WIF", pnlPct: "12%", holdPct: 0, at: 500 },
      null,
      "not an object",
      { runId: "missing-symbol", say: "Buy WIF", pnlPct: 1, holdPct: 0, at: 500 },
      makeEntry(2, { at: 300 }),
      makeEntry(3, { at: 200 }),
    ]);

    const parsed = parseHistory(raw);
    expect(parsed.map((e) => e.runId)).toEqual(["run-2", "run-3", "run-1"]);
  });

  test("returns empty for invalid JSON or non-array storage", () => {
    expect(parseHistory(null)).toEqual([]);
    expect(parseHistory("{not-json")).toEqual([]);
    expect(parseHistory(JSON.stringify({ runId: "run-1" }))).toEqual([]);
  });

  test("dedupes by runId keeping the newest entry", () => {
    const storage = memoryStorage();
    addHistoryEntry("live", makeEntry(1, { say: "old sentence", pnlPct: 10, at: 1_000 }), storage);
    addHistoryEntry("live", makeEntry(2, { at: 2_000 }), storage);
    addHistoryEntry("live", makeEntry(1, { say: "updated sentence", pnlPct: 25, at: 3_000 }), storage);

    const list = readHistory("live", storage);
    expect(list.map((e) => e.runId)).toEqual(["run-1", "run-2"]);
    expect(list[0]?.say).toBe("updated sentence");
    expect(list[0]?.pnlPct).toBe(25);

    const parsed = parseHistory(
      JSON.stringify([
        makeEntry(1, { say: "older", at: 1_000 }),
        makeEntry(1, { say: "newer", at: 5_000 }),
      ]),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.say).toBe("newer");
  });

  test("caps history at 50 newest entries", () => {
    const storage = memoryStorage();
    for (let i = 1; i <= MAX_HISTORY + 12; i++) {
      addHistoryEntry("live", makeEntry(i, { at: i * 1_000 }), storage);
    }

    const list = readHistory("live", storage);
    expect(list).toHaveLength(MAX_HISTORY);
    expect(list[0]?.runId).toBe(`run-${MAX_HISTORY + 12}`);
    expect(list[list.length - 1]?.runId).toBe("run-13");
  });

  test("deletes one entry without disturbing others", () => {
    const storage = memoryStorage();
    addHistoryEntry("live", makeEntry(1, { at: 1_000 }), storage);
    addHistoryEntry("live", makeEntry(2, { at: 2_000 }), storage);
    addHistoryEntry("live", makeEntry(3, { at: 3_000 }), storage);

    const after = deleteHistoryEntry("live", "run-2", storage);
    expect(after.map((e) => e.runId)).toEqual(["run-3", "run-1"]);
    expect(readHistory("live", storage).map((e) => e.runId)).toEqual(["run-3", "run-1"]);
  });

  test("isolates demo and live keys under gs.history.v1", () => {
    const storage = memoryStorage();
    expect(historyKey("demo")).toContain("gs.history.v1");
    expect(historyKey("live")).toContain("gs.history.v1");
    expect(historyKey("demo")).not.toBe(historyKey("live"));

    addHistoryEntry("demo", makeEntry(1), storage);
    addHistoryEntry("live", makeEntry(2), storage);

    expect(readHistory("demo", storage).map((e) => e.runId)).toEqual(["run-1"]);
    expect(readHistory("live", storage).map((e) => e.runId)).toEqual(["run-2"]);
  });
});
