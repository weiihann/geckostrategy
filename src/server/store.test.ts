import { describe, expect, test } from "bun:test";
import { ResultSchema, RunSchema } from "./schemas";
import { openRunStore } from "./store";
import type { Spec } from "../core/spec";
import type { Result, Run } from "../core/types";

const spec: Spec = {
  name: "test",
  universe: { dex: ["pumpswap"], created_after: "2026-12-02", created_before: "2026-12-03" },
  entry: { bar: "1m", expr: "close > open", min_age_bars: 1, latency_bars: 1 },
  exits: { stop_pct: 20, time_stop_bars: 60 },
  sizing: { size_usd: 10, max_open: 2 },
};

const verdict = { trades: 2, wins: 1, gross_sol: 1, net_sol: 0.5, gross_pct: 10, net_pct: 5, invested_sol: 10 };
const result: Result = {
  run_id: "abc",
  spec_hash: "h1",
  spec,
  created_at: 1,
  dataset_version: "d1",
  engine_version: "0.1.0",
  credits_used: 3,
  verdict,
  data_quality: {
    pools: 3,
    pools_without_data: 0,
    dead_pools: 1,
    fills_exact: 0,
    fills_approx: 4,
    rejected_fills: 1,
    current_only_inputs: [],
    bias_warning: null,
  },
  equity: [{ ts: 1, gross_sol: 1, net_sol: 0.5 }],
  fills: [],
  positions: [],
  holdout: { split_date: "2026-12-02", training: verdict, holdout: verdict, locked: true, specs_tried: 2, memo_signature: null },
  concentration: { mean_return_without_best_trade_pct: 2, top3_share_of_pnl: 0.5, baseline: verdict },
};

test("a stored result hides its holdout until a memo unlocks it", () => {
  const store = openRunStore(":memory:");
  store.put({ id: "abc", spec_hash: "h1", spec, lineage_id: null, status: "done", created_at: 1, finished_at: 2, error: null });
  store.putResult(result);

  const hidden = store.result("abc");
  expect(hidden?.holdout).toEqual({ split_date: "2026-12-02", training: verdict, holdout: null, locked: true, specs_tried: 2, memo_signature: null });

  store.unlock("abc", "sig");
  const shown = store.result("abc");
  expect(shown?.holdout.locked).toBe(false);
  expect(shown?.holdout.holdout).toEqual(verdict);
  expect(shown?.holdout.memo_signature).toBe("sig");
});

test("runs round trip and the schema twins match the contract", () => {
  const store = openRunStore(":memory:");
  const run: Run = { id: "r1", spec_hash: "h1", spec, lineage_id: "chat-1", status: "running", created_at: 1, finished_at: null, error: null };
  store.put(run);
  expect(store.get("r1")).toEqual(run);
  store.put({ ...run, status: "done", finished_at: 2 });
  store.put({ ...run, id: "r2", spec_hash: "h2" });
  expect(store.list(10).map((r) => r.id)).toEqual(["r2", "r1"]);
  expect(store.countLineage("chat-1")).toBe(2);
  expect(store.countLineage("none")).toBe(0);
  expect(ResultSchema.parse(result)).toEqual(result);
  expect(RunSchema.parse(run)).toEqual(run);
});
