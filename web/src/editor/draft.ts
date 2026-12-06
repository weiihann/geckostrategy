import { z } from "zod";
import type { RunResult } from "../../../src/core/result";
import { DEFAULT_PERIOD, DEFAULT_SIZE, MINUTE_MAX_DAYS, PeriodSchema, ScriptSchema, SizeSchema, type Period, type Script, type Size } from "../../../src/core/strategy";
import { AuthorSchema, authorOf, type Author } from "../../../src/script/author";
import { EXAMPLE_SCRIPTS, type ExampleScript } from "../../../src/script/examples";
import { defaultStorage, type StorageLike } from "../history";

/**
 * Where a draft came from: an empty program, one of the examples, or the run it was forked from. A fork keeps the
 * program and the description it started from, so the editor can tell when the description no longer fits the code.
 */
export type DraftOrigin =
  | { readonly kind: "blank" }
  | { readonly kind: "template"; readonly name: string }
  | { readonly kind: "fork"; readonly runId: string; readonly author: Author; readonly code: string; readonly description: string };

/** A program in the code editor with what it runs on. It becomes a `Script` when it runs. */
export interface EditorDraft {
  readonly code: string;
  /** The token as typed: a symbol, a name or a mint. */
  readonly token: string;
  /** The pool the run prices from. Null takes the first pool the search finds. */
  readonly pool: string | null;
  readonly period: Period;
  readonly size: Size;
  /** The bars `onBar` runs on. */
  readonly timeframe: "hour" | "minute";
  /** What the program does, one sentence per line. Empty names the run after its token. */
  readonly description: string;
  readonly origin: DraftOrigin;
  /** The run this draft made the last time it ran, so Edit code finds its way back here. */
  readonly produced: string | null;
  readonly at: number;
}

/** The run a draft forks: its id, its pool, and what it recorded about where its program came from. */
interface ForkedRun {
  readonly id: string;
  readonly pool: string;
  readonly arrivedVia?: RunResult["arrivedVia"];
}

/**
 * A fork's author as saved. A draft saved before runs recorded where they came from says "claude" for a program of unknown
 * origin, which reads as a custom one now.
 */
const ForkAuthorSchema: z.ZodType<Author> = AuthorSchema.or(z.literal("claude").transform((): Author => "custom"));

const DraftSchema: z.ZodType<EditorDraft> = z.object({
  code: z.string(),
  token: z.string(),
  pool: z.string().nullable(),
  period: PeriodSchema,
  size: SizeSchema,
  timeframe: z.enum(["hour", "minute"]),
  description: z.string(),
  origin: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("blank") }),
    z.object({ kind: z.literal("template"), name: z.string().min(1) }),
    z.object({ kind: z.literal("fork"), runId: z.string().min(1), author: ForkAuthorSchema, code: z.string(), description: z.string() }),
  ]),
  produced: z.string().min(1).nullable(),
  at: z.number().finite(),
});

/** What names a run whose program has no description. */
export const untitled = (token: string): string => `Your program on ${token}`;

/** What the editor starts from: an example program, or an empty one. */
export interface Starter {
  /** The example's name, or an empty string for the empty program. */
  readonly name: string;
  readonly label: string;
  readonly example: ExampleScript | null;
}

export const EMPTY_PROGRAM = `export default function onBar(t) {
  // t.bars holds the closed bars, newest first, and t.ta the indicators over them.
  // t.buy() spends the run's size at this bar's open. t.sell() sells everything held.
}
`;

export const STARTERS: readonly Starter[] = [
  ...EXAMPLE_SCRIPTS.map((example): Starter => ({ name: example.name, label: `${example.name} on ${example.script.token}`, example })),
  { name: "", label: "Empty program", example: null },
];

/** The starter Write code opens first: the first example. */
function firstStarter(): Starter {
  const starter = STARTERS[0];
  if (starter === undefined) throw new Error("The code editor needs at least one starter.");
  return starter;
}

/** A fresh draft on a starter, with the example's token, period, size and description. */
export function starterDraft(starter: Starter = firstStarter(), at = Date.now()): EditorDraft {
  const { script } = starter.example ?? {};
  return {
    code: script?.source ?? EMPTY_PROGRAM,
    token: script?.token ?? "",
    pool: null,
    period: script?.period ?? DEFAULT_PERIOD,
    size: script?.size ?? DEFAULT_SIZE,
    timeframe: script?.timeframe ?? "hour",
    description: script?.summary.join("\n") ?? "",
    origin: script === undefined ? { kind: "blank" } : { kind: "template", name: starter.name },
    produced: null,
    at,
  };
}

/** The starter a draft was started from, while it still holds that starter's program untouched. */
export function starterShown(draft: EditorDraft): Starter | null {
  if (draft.origin.kind === "fork") return null;
  const starter = STARTERS.find((s) => s.name === (draft.origin.kind === "template" ? draft.origin.name : ""));
  return starter !== undefined && draft.code === (starter.example?.script.source ?? EMPTY_PROGRAM) ? starter : null;
}

/** The slot a draft lives in among the saved ones: the run it forks, the example it started from, or the empty program. */
const slotOf = (origin: DraftOrigin): string =>
  origin.kind === "fork" ? `run:${origin.runId}` : origin.kind === "template" ? `example:${origin.name}` : "blank";

/** The run's program as a draft to edit, on the same pool, over the same period, with the same size and bars. */
export function forkDraft(run: ForkedRun, script: Script, at = Date.now()): EditorDraft {
  return {
    code: script.source,
    token: script.token,
    pool: run.pool,
    period: script.period,
    size: script.size,
    timeframe: script.timeframe ?? "hour",
    description: script.summary.join("\n"),
    origin: { kind: "fork", runId: run.id, author: authorOf(script, run.arrivedVia), code: script.source, description: script.summary.join("\n") },
    produced: null,
    at,
  };
}

/** Whether a fork's program has moved on from the one its description was written for, and the description has not. */
export function staleDescription(draft: EditorDraft): boolean {
  return draft.origin.kind === "fork" && draft.code !== draft.origin.code && draft.description === draft.origin.description;
}

/**
 * The draft that edits a run's program: the fork of that run, with whatever was typed since; else the draft that made
 * the run; else a fresh fork.
 */
export function draftFor(drafts: readonly EditorDraft[], run: ForkedRun, script: Script, at = Date.now()): EditorDraft {
  return (
    drafts.find((d) => slotOf(d.origin) === `run:${run.id}`) ??
    drafts.find((d) => d.produced === run.id) ??
    forkDraft(run, script, at)
  );
}

/** The draft to open from Write code: the one started from a starter, or a new one on the first starter. */
export function ownDraft(drafts: readonly EditorDraft[], at = Date.now()): EditorDraft {
  return drafts.find((d) => d.origin.kind !== "fork") ?? starterDraft(firstStarter(), at);
}

/** The draft on other bars. Minute bars cover at most MINUTE_MAX_DAYS days, so a longer period shortens to that. */
export function onTimeframe(draft: EditorDraft, timeframe: "hour" | "minute"): EditorDraft {
  const { period } = draft;
  if (timeframe !== "minute" || (period.type === "last_days" && period.days <= MINUTE_MAX_DAYS)) return { ...draft, timeframe };
  return { ...draft, timeframe, period: { type: "last_days", days: MINUTE_MAX_DAYS } };
}

export type Built = { readonly ok: true; readonly script: Script } | { readonly ok: false; readonly problem: string };

/** The draft as the script the server runs. A draft that cannot run says why in one sentence. */
export function scriptOf(draft: EditorDraft): Built {
  const lines = draft.description.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const summary = lines.length > 0 ? lines : [untitled(draft.token.trim())];
  if (draft.token.trim() === "") return { ok: false, problem: "Name a token." };
  if (!ScriptSchema.shape.source.safeParse(draft.code).success) return { ok: false, problem: draft.code === "" ? "The program is empty." : "The program is too long." };
  if (!ScriptSchema.shape.summary.safeParse(summary).success) return { ok: false, problem: "Keep the description to 12 lines of at most 300 characters each." };
  return {
    ok: true,
    script: {
      token: draft.token.trim(),
      source: draft.code,
      summary,
      assumptions: [],
      size: draft.size,
      period: draft.period,
      ...(draft.timeframe === "minute" ? { timeframe: "minute" as const } : {}),
      author: "trader",
    },
  };
}

/** Drafts kept at once, the newest edited first. */
export const MAX_DRAFTS = 8;

export const draftsKey = (kind: "demo" | "live"): string => `gs.drafts.v1.${kind}`;

/** The saved drafts, newest edited first, dropping a store this page cannot read. */
export function parseDrafts(raw: string | null): EditorDraft[] {
  let decoded: unknown;
  try {
    decoded = raw === null ? [] : JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(decoded)) return [];
  const drafts: EditorDraft[] = [];
  for (const item of decoded) {
    const parsed = DraftSchema.safeParse(item);
    if (parsed.success) drafts.push(parsed.data);
  }
  return drafts.sort((a, b) => b.at - a.at).slice(0, MAX_DRAFTS);
}

export function readDrafts(kind: "demo" | "live", storage: StorageLike | null = defaultStorage()): EditorDraft[] {
  if (storage === null) return [];
  try {
    return parseDrafts(storage.getItem(draftsKey(kind)));
  } catch {
    return [];
  }
}

export function writeDrafts(kind: "demo" | "live", drafts: readonly EditorDraft[], storage: StorageLike | null = defaultStorage()): void {
  if (storage === null) return;
  try {
    storage.setItem(draftsKey(kind), JSON.stringify(drafts));
  } catch {
    // Private browsing or a full quota keep the draft in memory for this session.
  }
}

/** The drafts with `next` in place of the one it edits, newest first, and the oldest dropped past the cap. */
export function withDraft(drafts: readonly EditorDraft[], next: EditorDraft): EditorDraft[] {
  const slot = slotOf(next.origin);
  return [next, ...drafts.filter((d) => slotOf(d.origin) !== slot)].sort((a, b) => b.at - a.at).slice(0, MAX_DRAFTS);
}

/** Keeps `next` among the saved drafts and returns them, newest first. */
export function saveDraft(kind: "demo" | "live", next: EditorDraft, storage: StorageLike | null = defaultStorage()): EditorDraft[] {
  const updated = withDraft(readDrafts(kind, storage), next);
  writeDrafts(kind, updated, storage);
  return updated;
}
