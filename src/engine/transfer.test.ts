import { describe, expect, test } from "bun:test";
import type { Exit } from "../core/strategy";
import { strategy } from "./fixtures";
import { transfer } from "./transfer";

describe("transfer", () => {
  test("a levels rule becomes percents from the entry, bought at launch", () => {
    const s = strategy({ type: "price", op: "touch", usd: 0.2 }, [
      { type: "price", op: "touch", usd: 0.3, portion: 0.5 },
      { type: "price", op: "<=", usd: 0.15, portion: 1 },
    ]);
    const t = transfer(s, 0.2);
    if (!t.ok) throw new Error(t.reason);
    expect(t.strategy.entry).toEqual({ type: "at_start" });
    expect(t.strategy.period).toEqual({ type: "since_launch" });
    expect(t.strategy.exits.map((e) => [e.type, "pct" in e ? Math.round(e.pct * 1e9) / 1e9 : null, "portion" in e ? e.portion : null])).toEqual([
      ["gain_pct", 50, 0.5],
      ["loss_pct", 25, null],
    ]);
    expect(t.conversion).toEqual([
      "The entry at $0.20 became a buy at launch.",
      "The take profit at $0.30 became up 50% on the entry price.",
      "The stop at $0.15 became down 25% on the entry price.",
    ]);
  });

  test("a schedule, market cap and percent rule moves unchanged", () => {
    const exits: Exit[] = [
      { type: "market_cap", op: "touch", usd: 5_000_000, portion: "rest" },
      { type: "trailing_pct", pct: 20 },
      { type: "after_hours", hours: 48 },
    ];
    const s = strategy({ type: "schedule", every_hours: 24 }, exits);
    expect(transfer(s, null)).toEqual({ ok: true, strategy: s, conversion: [] });
  });

  test("a fixed price entry moves even when the source run never bought", () => {
    const t = transfer(strategy({ type: "price", op: "<=", usd: 0.1 }, [{ type: "gain_pct", pct: 100, portion: "rest" }]), null);
    expect(t.ok && t.strategy.entry).toEqual({ type: "at_start" });
  });

  test.each([
    { name: "price exits with no entry price", exits: [{ type: "price", op: "touch", usd: 0.3, portion: "rest" }] satisfies Exit[], entry: null },
    { name: "a stop that sells part", exits: [{ type: "price", op: "touch", usd: 0.15, portion: 0.5 }] satisfies Exit[], entry: 0.2 },
    { name: "a level at the entry price", exits: [{ type: "price", op: "touch", usd: 0.2, portion: "rest" }] satisfies Exit[], entry: 0.2 },
  ])("refuses $name with a reason", ({ exits, entry }) => {
    const t = transfer(strategy({ type: "price", op: "touch", usd: 0.2 }, exits), entry);
    expect(t.ok).toBe(false);
    expect(!t.ok && t.reason.length > 0).toBe(true);
  });
});
