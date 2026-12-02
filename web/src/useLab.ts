/** The lab's state: the sentence, its parse, the versions run from it, and the run and stress work in flight. */
import { useCallback, useMemo, useRef, useState } from "react";
import type { Progress, ProgressStep } from "../../src/core/api";
import type { ParseResult } from "../../src/core/parse";
import { complete } from "../../src/core/strategy";
import { parseStrategy } from "../../src/parse";
import type { Completion, Draft, Size } from "../../src/core/strategy";
import type { RunError, RunResult, StressResult } from "../../src/core/result";
import type { DataSource } from "./data/source";

/** One run of one sentence. `result` stays null while the engine works, and `steps` is the progress so far. */
export interface Version {
  readonly n: number;
  readonly text: string;
  readonly draft: Draft;
  /** The version this one changed from, or null for the first. */
  readonly parent: number | null;
  readonly steps: readonly Progress[];
  readonly result: RunResult | null;
}

export type RunState = { readonly status: "idle" } | { readonly status: "error"; readonly error: RunError };
/** Every open state names the size it stressed at, so the size chips stay on screen while a rerun works. */
export type StressState =
  | { readonly status: "closed" }
  | { readonly status: "running"; readonly size: Size; readonly steps: readonly Progress[] }
  | { readonly status: "done"; readonly size: Size; readonly result: StressResult }
  | { readonly status: "error"; readonly size: Size; readonly message: string };

const STEP_ORDER: readonly ProgressStep[] = ["token", "candles", "zoom", "costs", "simulate", "universe", "pools"];

function upsert(steps: readonly Progress[], p: Progress): Progress[] {
  const next = [...steps];
  const i = next.findIndex((s) => s.step === p.step);
  if (i < 0) next.push(p);
  else next[i] = p;
  return next.sort((a, b) => STEP_ORDER.indexOf(a.step) - STEP_ORDER.indexOf(b.step));
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface Lab {
  readonly text: string;
  readonly parsed: ParseResult;
  readonly completion: Completion;
  readonly versions: readonly Version[];
  readonly current: Version | null;
  readonly run: RunState;
  readonly stress: StressState;
  readonly drawer: boolean;
  readonly pickerOpen: boolean;
  readonly pool: string | null;
  readonly now: Date;
  readonly canRun: boolean;
  setText(text: string): void;
  setPool(pool: string | null): void;
  setPickerOpen(open: boolean): void;
  setDrawer(open: boolean): void;
  /** Runs a sentence as a new version, or selects the version that already ran it. */
  runText(text: string, opts?: { readonly parent?: number | null; readonly pool?: string | null }): Promise<void>;
  select(n: number): void;
  dismissError(): void;
  openStress(request: { readonly runId: string; readonly size: Size }): Promise<void>;
  closeStress(): void;
}

/** A run reopened from the lab URL: its sentence goes back in the composer and the run becomes v1. */
export interface Restored {
  readonly text: string;
  readonly result: RunResult;
}

export function useLab(source: DataSource, restored: Restored | null): Lab {
  const now = useMemo(() => new Date(), []);
  const [text, setTextState] = useState(restored?.text ?? "");
  const parsed = useMemo(() => parseStrategy(text, { now }), [text, now]);
  const completion = useMemo(() => complete(parsed.draft), [parsed]);
  const canRun = parsed.refusals.length === 0 && parsed.questions.length === 0 && completion.ok;

  const [versions, setVersions] = useState<readonly Version[]>(() =>
    restored ? [{ n: 1, text: restored.text, draft: parseStrategy(restored.text, { now }).draft, parent: null, steps: [], result: restored.result }] : [],
  );
  const [currentN, setCurrentN] = useState<number | null>(restored ? 1 : null);
  const [run, setRun] = useState<RunState>({ status: "idle" });
  const [stress, setStress] = useState<StressState>({ status: "closed" });
  const [drawer, setDrawer] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pool, setPool] = useState<string | null>(restored?.result.token.pool.address ?? null);

  const versionsRef = useRef(versions);
  versionsRef.current = versions;
  const runToken = useRef(0);
  const stressToken = useRef(0);
  const counter = useRef(restored ? 1 : 0);

  const runText = useCallback(
    async (nextText: string, opts: { readonly parent?: number | null; readonly pool?: string | null } = {}) => {
      const p = parseStrategy(nextText, { now });
      const c = complete(p.draft);
      if (!c.ok || p.refusals.length > 0 || p.questions.length > 0) return;
      // The sentence is the source of truth: whatever runs, or is reselected, is what the composer and card show.
      setTextState(nextText);
      const existing = versionsRef.current.find((v) => v.text === nextText && v.result !== null);
      if (existing) {
        setCurrentN(existing.n);
        return;
      }
      const n = ++counter.current;
      const parent = opts.parent ?? null;
      setVersions((vs) => [...vs, { n, text: nextText, draft: p.draft, parent, steps: [], result: null }]);
      setCurrentN(n);
      setRun({ status: "idle" });
      setPickerOpen(false);
      setStress({ status: "closed" });
      setDrawer(false);
      const token = ++runToken.current;
      const candidates = await source.searchTokens(c.strategy.token);
      const chosen = candidates.find((k) => k.pool.address === opts.pool) ?? candidates[0];
      if (token !== runToken.current) return;
      if (!chosen) {
        setVersions((vs) => vs.filter((v) => v.n !== n));
        setCurrentN(parent);
        setRun({ status: "error", error: { code: "token_not_found", message: source.kind === "demo" ? `${c.strategy.token} isn't in this demo. The card lists the tokens it ships with.` : `CoinGecko has no Solana pool for ${c.strategy.token}.` } });
        return;
      }
      const outcome = await source.run({ strategy: c.strategy, defaulted: c.defaulted, pool: chosen.pool.address }, (progress) => {
        if (token !== runToken.current) return;
        setVersions((vs) => vs.map((v) => (v.n === n ? { ...v, steps: upsert(v.steps, progress) } : v)));
      });
      if (token !== runToken.current) return;
      if (outcome.ok) {
        setVersions((vs) => vs.map((v) => (v.n === n ? { ...v, result: outcome.result } : v)));
      } else {
        setVersions((vs) => vs.filter((v) => v.n !== n));
        setCurrentN(parent);
        setRun({ status: "error", error: outcome.error });
      }
    },
    [source, now],
  );

  const select = useCallback((n: number) => {
    runToken.current++;
    const chosen = versionsRef.current.find((v) => v.n === n);
    if (chosen) setTextState(chosen.text);
    setVersions((vs) => vs.filter((v) => v.result !== null || v.n === n));
    setCurrentN(n);
    setRun({ status: "idle" });
    setStress({ status: "closed" });
    setDrawer(false);
  }, []);

  const dismissError = useCallback(() => setRun({ status: "idle" }), []);

  const openStress = useCallback(
    async (request: { readonly runId: string; readonly size: Size }) => {
      const { size } = request;
      setStress({ status: "running", size, steps: [] });
      setDrawer(false);
      const token = ++stressToken.current;
      const outcome = await source.stress(request, (progress) => {
        if (token !== stressToken.current) return;
        setStress((s) => (s.status === "running" ? { ...s, steps: upsert(s.steps, progress) } : s));
      });
      if (token !== stressToken.current) return;
      setStress(outcome.ok ? { status: "done", size, result: outcome.result } : { status: "error", size, message: outcome.error.message });
    },
    [source],
  );

  const closeStress = useCallback(() => {
    stressToken.current++;
    setStress({ status: "closed" });
  }, []);

  const current = versions.find((v) => v.n === currentN) ?? null;

  return {
    text,
    parsed,
    completion,
    canRun,
    versions,
    current,
    run,
    stress,
    drawer,
    pickerOpen,
    pool,
    now,
    setText: setTextState,
    setPool,
    setPickerOpen,
    setDrawer,
    runText,
    select,
    dismissError,
    openStress,
    closeStress,
  };
}

export type { Draft };
