import { describe, expect, test } from "bun:test";
import { scriptTimelineFn } from "../../../src/script/adapter";
import type { Candle } from "../../../src/core/result";
import type { Market } from "../../../src/engine/api";
import { ScriptError } from "../../../src/script/error";
import { loadQuickJS } from "../../../src/script/sandbox";
import { PERIOD_CHOICES, periodChoices } from "../describe";
import { createLiveSource, type OpenStream } from "../data/live";
import { type StorageLike } from "../history";
import { EMPTY_PROGRAM, MAX_DRAFTS, STARTERS, draftFor, draftsKey, forkDraft, onTimeframe, ownDraft, parseDrafts, readDrafts, saveDraft, scriptOf, staleDescription, starterDraft, starterShown, withDraft, type EditorDraft } from "./draft";
import { AUTHORS } from "../components/Authorship";
import { noteOf, problemOf, statusOf } from "./problem";

const [rsi, cross, breakout] = STARTERS;
if (rsi === undefined || cross === undefined || breakout === undefined) throw new Error("The examples are the starters.");

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
}

describe("an editor draft", () => {
  test("starts from an example, over the app's default period of 90 days, and runs as the trader's own program", () => {
    const draft = ownDraft([], 1_000);
    expect(draft).toMatchObject({ origin: { kind: "template", name: "RSI dip" }, token: "WIF", pool: null, produced: null });
    const example = rsi.example!.script;
    expect(draft.code).toBe(example.source);
    expect(draft.description).toBe(example.summary.join("\n"));
    expect(draft.period).toEqual({ type: "last_days", days: 90 });
    const built = scriptOf(draft);
    if (!built.ok) throw new Error(built.problem);
    expect(built.script).toEqual({
      token: "WIF",
      source: example.source,
      summary: [...example.summary],
      assumptions: [],
      size: example.size,
      period: { type: "last_days", days: 90 },
      author: "trader",
    });
  });

  test("Edit code forks a run with its code, pool, period, size and bars, and says whose program it was", () => {
    const { source, summary, size, token } = breakout.example!.script;
    const script = { ...breakout.example!.script, timeframe: "minute" as const, period: { type: "last_days" as const, days: 3 } };
    expect(forkDraft({ id: "run-9", pool: "pool-9" }, script, 5_000)).toEqual({
      code: source,
      token,
      pool: "pool-9",
      period: { type: "last_days", days: 3 },
      size,
      timeframe: "minute",
      description: summary.join("\n"),
      origin: { kind: "fork", runId: "run-9", author: "example", code: source, description: summary.join("\n") },
      produced: null,
      at: 5_000,
    });
    // A program nothing says where it came from is a custom one, and one whose run came in through the connector is the agent's.
    const unowned = { ...script, source: "export default function onBar(t) {\n  t.buy();\n}\n" };
    expect(forkDraft({ id: "r", pool: "p" }, unowned, 0).origin).toMatchObject({ kind: "fork", runId: "r", author: "custom" });
    expect(forkDraft({ id: "r", pool: "p", arrivedVia: "mcp" }, unowned, 0).origin).toMatchObject({ kind: "fork", runId: "r", author: "agent" });
    // A program the lab built from a sentence is the trader's own, so its fork says so too.
    expect(forkDraft({ id: "t", pool: "p" }, cross.example!.script, 0).origin).toMatchObject({ kind: "fork", runId: "t", author: "trader" });
    const forked = scriptOf(forkDraft({ id: "r", pool: "p" }, script, 0));
    if (!forked.ok) throw new Error(forked.problem);
    expect(forked.script).toMatchObject({ author: "trader", timeframe: "minute", assumptions: [] });
    expect("template" in forked.script).toBe(false);
  });

  test("a fork whose program moved on, but whose description stayed, is flagged until the description moves too", () => {
    const fork = forkDraft({ id: "run-9", pool: "pool-9" }, breakout.example!.script, 0);
    expect(staleDescription(fork)).toBe(false);
    const edited = { ...fork, code: fork.code.replace("7 * 24", "5 * 24") };
    expect(edited.code).not.toBe(fork.code);
    expect(staleDescription(edited)).toBe(true);
    expect(staleDescription({ ...edited, description: `${fork.description}\nNow over 5 days.` })).toBe(false);
    expect(staleDescription({ ...fork, description: "Mine now." })).toBe(false);
    expect(staleDescription({ ...edited, code: fork.code })).toBe(false);
    expect(staleDescription({ ...ownDraft([]), code: "export default function onBar() {}" })).toBe(false);
  });

  test("Edit code returns to the fork already started, else the draft that made the run, else a fresh fork", () => {
    const run = { id: "run-9", pool: "pool-9" };
    const script = rsi.example!.script;
    const typedSince: EditorDraft = { ...forkDraft(run, script, 1), code: "export default function onBar(t) {\n  t.sell();\n}\n" };
    const mine: EditorDraft = { ...ownDraft([], 2), produced: "run-10" };
    const drafts = [mine, typedSince];
    expect(draftFor(drafts, run, script, 9)).toBe(typedSince);
    expect(draftFor(drafts, { id: "run-10", pool: "p" }, script, 9)).toBe(mine);
    expect(draftFor(drafts, { id: "run-11", pool: "pool-11" }, script, 9)).toEqual(forkDraft({ id: "run-11", pool: "pool-11" }, script, 9));
  });

  test("Write code reopens the draft started from a starter, with what was typed, or a new one on the first starter", () => {
    const fork = forkDraft({ id: "run-9", pool: "pool-9" }, rsi.example!.script, 1);
    expect(ownDraft([fork], 7)).toEqual(starterDraft(rsi, 7));
    const typed: EditorDraft = { ...ownDraft([], 3), code: "export default function onBar(t) {\n  t.buy();\n}\n" };
    expect(ownDraft([fork, typed], 7)).toBe(typed);
  });

  test("the starter can be swapped only while its program is untouched, and an empty starter asks for a token", () => {
    const draft = ownDraft([]);
    const [last] = STARTERS.slice(-1);
    if (last === undefined) throw new Error("no starters");
    const empty = starterDraft(last, 0);
    expect(starterShown(draft)).toBe(rsi);
    expect(starterShown({ ...draft, code: `${draft.code}\n` })).toBeNull();
    expect(starterShown({ ...draft, description: "Mine now.", period: { type: "since_launch" } })).toBe(rsi);
    expect(empty).toMatchObject({ code: EMPTY_PROGRAM, token: "", origin: { kind: "blank" }, period: { type: "last_days", days: 90 } });
    expect(starterShown(empty)).toBe(last);
    expect(starterShown({ ...empty, token: "BONK" })).toBe(last);
    expect(scriptOf(empty)).toEqual({ ok: false, problem: "Name a token." });
  });

  test("a draft that cannot run says why in one sentence", () => {
    const draft = ownDraft([]);
    expect(scriptOf({ ...draft, code: "" })).toEqual({ ok: false, problem: "The program is empty." });
    expect(scriptOf({ ...draft, code: "x".repeat(16_001) })).toEqual({ ok: false, problem: "The program is too long." });
    expect(scriptOf({ ...draft, description: "line\n\n".repeat(13) })).toEqual({ ok: false, problem: "Keep the description to 12 lines of at most 300 characters each." });
    expect(scriptOf({ ...draft, description: "x".repeat(301) })).toEqual({ ok: false, problem: "Keep the description to 12 lines of at most 300 characters each." });
  });

  test("names a run with no description after its token, and drops the blank lines of one with a description", () => {
    const draft = ownDraft([]);
    const unnamed = scriptOf({ ...draft, token: " BONK ", description: " \n " });
    expect(unnamed.ok && unnamed.script.summary).toEqual(["Your program on BONK"]);
    expect(unnamed.ok && unnamed.script.token).toBe("BONK");
    const described = scriptOf({ ...draft, description: "Buys the dip.\n\nSells the bounce.\n" });
    expect(described.ok && described.script.summary).toEqual(["Buys the dip.", "Sells the bounce."]);
  });

  test("minute bars shorten a period past their limit and offer only periods that fit", () => {
    const draft = { ...ownDraft([]), period: { type: "last_days" as const, days: 90 } };
    expect(onTimeframe(draft, "minute")).toMatchObject({ timeframe: "minute", period: { type: "last_days", days: 14 } });
    expect(onTimeframe({ ...draft, period: { type: "last_days", days: 7 } }, "minute")).toMatchObject({ timeframe: "minute", period: { type: "last_days", days: 7 } });
    expect(onTimeframe(onTimeframe(draft, "minute"), "hour")).toMatchObject({ timeframe: "hour", period: { type: "last_days", days: 14 } });
    expect(periodChoices("hour", draft.period)).toEqual(PERIOD_CHOICES);
    expect(periodChoices("minute", { type: "last_days", days: 14 })).toEqual([{ type: "last_days", days: 7 }, { type: "last_days", days: 14 }]);
    expect(periodChoices("minute", draft.period)).toEqual([draft.period, { type: "last_days", days: 7 }, { type: "last_days", days: 14 }]);
  });
});

describe("saved drafts", () => {
  test("save locally, newest edited first and each in its own slot, apart from the demo's, dropping what cannot be read", () => {
    const storage = memoryStorage();
    const mine = ownDraft([], 1_000);
    const saved = saveDraft("live", mine, storage);
    expect(readDrafts("live", storage)).toEqual([mine]);
    expect(readDrafts("demo", storage)).toEqual([]);
    expect(draftsKey("live")).not.toBe(draftsKey("demo"));

    const typed: EditorDraft = { ...mine, code: "export default function onBar(t) {\n  t.buy();\n}\n", at: 2_000 };
    const fork = forkDraft({ id: "run-9", pool: "pool-9" }, cross.example!.script, 1_500);
    saveDraft("live", typed, storage);
    const both = saveDraft("live", fork, storage);
    expect(both).toEqual([typed, fork]);
    expect(readDrafts("live", storage)).toEqual([typed, fork]);

    const again = saveDraft("live", { ...fork, description: "Buys the dip." }, storage);
    expect(again.map((d) => [d.origin, d.description])).toEqual([[typed.origin, typed.description], [fork.origin, "Buys the dip."]]);

    expect(parseDrafts("{broken")).toEqual([]);
    expect(parseDrafts(JSON.stringify({ code: "x" }))).toEqual([]);
    expect(parseDrafts(JSON.stringify([{ ...typed, timeframe: "weekly" }, null, typed]))).toEqual([typed]);
    // A fork saved without the program it started from cannot say whether its description still fits.
    expect(parseDrafts(JSON.stringify([fork, { ...fork, origin: { kind: "fork", runId: "run-9", author: "example" } }]))).toEqual([fork]);
  });

  test("a fork saved before runs recorded where a program came from still loads, and reads as a custom program", () => {
    const fork = forkDraft({ id: "run-9", pool: "pool-9" }, rsi.example!.script, 1_500);
    // The name that build saved for a program whose origin nothing recorded.
    const saved = JSON.stringify([{ ...fork, origin: { kind: "fork", runId: "run-9", author: "claude", code: fork.code, description: fork.description } }]);
    const storage = memoryStorage();
    storage.setItem(draftsKey("live"), saved);
    const [loaded] = readDrafts("live", storage);
    if (loaded?.origin.kind !== "fork") throw new Error("the saved fork did not load");
    expect(loaded.origin).toMatchObject({ runId: "run-9", code: fork.code, description: fork.description });
    expect(AUTHORS[loaded.origin.author].label).toBe("Custom program");
  });

  test("keep the newest edited past the cap, and a full or absent store loses nothing from the session", () => {
    const script = rsi.example!.script;
    const drafts = Array.from({ length: MAX_DRAFTS + 3 }, (_, i) => forkDraft({ id: `run-${i}`, pool: `pool-${i}` }, script, i));
    const resaved = { ...drafts[0]!, at: 100 };
    expect(withDraft(drafts, resaved)).toEqual([resaved, ...drafts.slice(-(MAX_DRAFTS - 1)).reverse()]);
    const full = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
    expect(saveDraft("live", ownDraft([]), full)).toHaveLength(1);
    expect(readDrafts("live", null)).toEqual([]);
  });
});

describe("a run that comes back to the editor", () => {
  const from = Date.UTC(2026, 10, 2, 14) / 1000;
  const market: Market = {
    from,
    to: from + 6 * 3_600,
    hourly: Array.from({ length: 30 }, (_, i): Candle => [from - (30 - i) * 3_600, 1, 1.01, 0.99, 1, 100]),
    supply: null,
    zoom: new Map(),
  };
  const source = 'export default function onBar(t) {\n  const rsi = t.ta.rsi(14);\n  if (rsi.foo.bar) t.buy();\n}';

  test("a script the sandbox refuses comes back from the run stream at its line, with the sandbox's words", async () => {
    const timeline = scriptTimelineFn(await loadQuickJS(), source, { minutes: null, sizeUsd: () => 1_000 });
    let message: string;
    try {
      timeline(market);
      throw new Error("the script should have failed");
    } catch (error) {
      if (!(error instanceof ScriptError)) throw error;
      message = error.message;
    }

    const stream = Promise.withResolvers<{ message: (data: string) => void }>();
    const openStream: OpenStream = (_url, on) => {
      stream.resolve(on);
      return () => undefined;
    };
    const built = scriptOf({ ...ownDraft([]), code: source });
    if (!built.ok) throw new Error(built.problem);
    const live = createLiveSource({ fetch: () => Promise.resolve(Response.json({ id: "abc123" })), openStream });
    const pending = live.run({ plan: { kind: "script", script: built.script }, defaulted: [], pool: "pool" }, () => undefined);
    (await stream.promise).message(JSON.stringify({ type: "outcome", outcome: { ok: false, error: { code: "script_error", message } } }));
    const outcome = await pending;
    if (outcome.ok) throw new Error("the run should have failed");

    const problem = problemOf(outcome.error);
    expect(problem).toEqual({ line: 3, column: 14, bar: "Nov 1, 08:00 UTC", text: "TypeError: cannot read property 'bar' of undefined" });
    expect(statusOf(problem)).toBe("The run stopped on line 3.");
    expect(noteOf(problem)).toBe("Stopped at Nov 1, 08:00 UTC. TypeError: cannot read property 'bar' of undefined");
  });

  test("a run refused for another reason keeps the server's message and has no line", () => {
    const limit = "This address already has 2 runs going. Wait for one to finish, then try again.";
    const problem = problemOf({ code: "rate_limited", message: limit });
    expect(problem).toEqual({ line: null, column: null, bar: null, text: limit });
    expect(statusOf(problem)).toBe(limit);
    expect(noteOf(problem)).toBe(limit);
  });
});
