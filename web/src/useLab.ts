import { useCallback, useMemo, useRef, useState } from "react";
import type { Progress, ProgressStep } from "../../src/core/api";
import type { ParseResult } from "../../src/core/parse";
import { parseStrategy } from "../../src/parse";
import { completePlan, type PlanCompletion } from "../../src/script/templates";
import type { Defaulted, Plan, Script } from "../../src/core/strategy";
import type { RunError, RunOutcome, RunResult } from "../../src/core/result";
import type { DataSource } from "./data/source";

/** A finished run and the sentence that made it. A run carries no sentence, so the lab keeps it alongside. */
export interface Tested {
  readonly text: string;
  readonly result: RunResult;
}

/** A script and the sentence it stands for. `defaulted` names the size or period the trader never said. */
export interface ShownScript {
  readonly text: string;
  readonly script: Script;
  readonly defaulted: readonly Defaulted[];
}

/** `steps` is the progress so far of the run in flight. `script` is the script it runs, once one exists. */
export type RunState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly title: string; readonly steps: readonly Progress[]; readonly script: ShownScript | null }
  | { readonly status: "problem"; readonly error: RunError; readonly script: ShownScript | null };

export type Phase = "home" | "running" | "result" | "problem";

/** Derives page phase from lab state. Typing with no result stays home; typing over a result keeps the result. */
export function phaseOf(state: {
  readonly text: string;
  readonly run: Pick<RunState, "status">;
  readonly current: Pick<Tested, "text"> | null;
}): Phase {
  if (state.run.status === "problem") return "problem";
  if (state.run.status === "running") return "running";
  if (state.current !== null) return "result";
  return "home";
}

export type Route =
  | { readonly kind: "plan"; readonly plan: Plan; readonly defaulted: readonly Defaulted[]; readonly unread: readonly string[] }
  | { readonly kind: "wait" };
export function routeOf(text: string, parsed: ParseResult, completion: PlanCompletion): Route {
  if (text.trim() === "") return { kind: "wait" };
  if (parsed.refusals.length > 0 || !completion.ok || parsed.questions.length > 0) return { kind: "wait" };
  return { kind: "plan", plan: completion.plan, defaulted: completion.defaulted, unread: parsed.unread.map((u) => text.slice(u.start, u.end)) };
}

const STEP_ORDER: readonly ProgressStep[] = ["token", "candles", "zoom", "costs", "simulate"];

function upsert(steps: readonly Progress[], p: Progress): Progress[] {
  const next = [...steps];
  const i = next.findIndex((s) => s.step === p.step);
  if (i < 0) next.push(p);
  else next[i] = p;
  return next.sort((a, b) => STEP_ORDER.indexOf(a.step) - STEP_ORDER.indexOf(b.step));
}

export interface Lab {
  readonly text: string;
  readonly parsed: ParseResult;
  readonly completion: PlanCompletion;
  /** The last run that finished. A new run replaces it once it finishes; a failed one leaves it. */
  readonly current: Tested | null;
  readonly run: RunState;
  /** A script the card shows while the sentence is unchanged. A template belongs to its sentence, so the sentence's card shows it. */
  readonly script: ShownScript | null;
  readonly pickerOpen: boolean;
  readonly pool: string | null;
  readonly now: Date;
  setText(text: string): void;
  setPool(pool: string | null): void;
  setPickerOpen(open: boolean): void;
  runSentence(text: string, pool: string | null): Promise<void>;
  runScript(shown: ShownScript, pool: string | null): Promise<void>;
  open(tested: Tested): void;
  reset(): void;
  dismiss(): void;
  cancel(): void;
  retry(): void;
  /** Runs a plan the page built, as a cohort row's plan on its token, and shows it with `text` in the composer. */
  runOn(text: string, plan: Plan, defaulted: readonly Defaulted[], pool: string): Promise<void>;
}

/** `restored` is a run reopened from the lab URL: its sentence goes back in the composer and it becomes the current run. */
export function useLab(source: DataSource, restored: Tested | null, onComplete?: (tested: Tested) => void): Lab {
  const now = useMemo(() => new Date(), []);
  const [text, setTextState] = useState(restored?.text ?? "");
  const parsed = useMemo(() => parseStrategy(text, { now }), [text, now]);
  const completion = useMemo(() => completePlan(parsed.draft, parsed.assumed), [parsed]);

  const [current, setCurrent] = useState<Tested | null>(restored);
  const [run, setRun] = useState<RunState>({ status: "idle" });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pool, setPool] = useState<string | null>(restored?.result.token.pool.address ?? null);
  const runToken = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastAttempt = useRef<(() => Promise<void>) | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const script = useMemo((): ShownScript | null => {
    const shown = run.status !== "idle" && run.script !== null
      ? run.script
      : current?.result.plan.kind === "script" && current.result.plan.script.template === undefined
        ? { text: current.text, script: current.result.plan.script, defaulted: current.result.defaulted }
        : null;
    return shown !== null && shown.text === text ? shown : null;
  }, [run, current, text]);

  /** Starts a run and returns its token and abort signal. A later run or cancel aborts this one. */
  const begin = useCallback((nextText: string, title: string, shown: ShownScript | null): { readonly token: number; readonly signal: AbortSignal } => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setTextState(nextText);
    setRun({ status: "running", title, steps: [], script: shown });
    setPickerOpen(false);
    return { token: ++runToken.current, signal: controller.signal };
  }, []);

  const progressFor = useCallback((token: number) => (progress: Progress) => {
    if (token !== runToken.current) return;
    setRun((r) => (r.status === "running" ? { ...r, steps: upsert(r.steps, progress) } : r));
  }, []);

  const runPlan = useCallback(
    async (plan: Plan, defaulted: readonly Defaulted[], preferred: string | null, onProgress: (p: Progress) => void, signal: AbortSignal): Promise<RunOutcome> => {
      const name = plan.kind === "rule" ? plan.strategy.token : plan.script.token;
      const candidates = await source.searchTokens(name);
      if (signal.aborted) return { ok: false, error: { code: "upstream", message: "Run cancelled." } };
      const chosen = candidates.find((k) => k.pool.address === preferred) ?? candidates[0];
      if (!chosen) {
        const message = source.kind === "demo" ? `${name} isn't in this demo.` : `CoinGecko has no Solana pool for ${name}.`;
        return { ok: false, error: { code: "token_not_found", message } };
      }
      return source.run({ plan, defaulted, pool: chosen.pool.address }, onProgress, signal);
    },
    [source],
  );

  const settle = useCallback((token: number, nextText: string, outcome: RunOutcome, shown: ShownScript | null) => {
    if (token !== runToken.current) return;
    abortRef.current = null;
    if (outcome.ok) {
      const tested: Tested = { text: nextText, result: outcome.result };
      setCurrent(tested);
      setPool(outcome.result.token.pool.address);
      setRun({ status: "idle" });
      onCompleteRef.current?.(tested);
    } else {
      setRun({ status: "problem", error: outcome.error, script: shown });
    }
  }, []);

  /** Runs a plan and settles the lab on its outcome. `shown` is the program the card shows while it runs, for a script a model wrote. */
  const runAs = useCallback(
    async (nextText: string, plan: Plan, defaulted: readonly Defaulted[], chosenPool: string | null, shown: ShownScript | null) => {
      lastAttempt.current = () => runAs(nextText, plan, defaulted, chosenPool, shown);
      const { token, signal } = begin(nextText, plan.kind === "rule" ? "Testing the rule" : "Testing the script", shown);
      const outcome = await runPlan(plan, defaulted, chosenPool, progressFor(token), signal).catch((e: unknown): RunOutcome => ({
        ok: false,
        error: { code: "upstream", message: e instanceof Error ? e.message : "The run failed." },
      }));
      settle(token, nextText, outcome, shown);
    },
    [begin, runPlan, progressFor, settle],
  );

  const runSentence = useCallback(
    async (nextText: string, chosenPool: string | null) => {
      const p = parseStrategy(nextText, { now });
      const r = routeOf(nextText, p, completePlan(p.draft, p.assumed));
      if (r.kind !== "plan") return;
      await runAs(nextText, r.plan, r.defaulted, chosenPool, null);
    },
    [now, runAs],
  );

  const runScript = useCallback(
    async (shown: ShownScript, preferred: string | null) => {
      await runAs(shown.text, { kind: "script", script: shown.script }, shown.defaulted, preferred, shown);
    },
    [runAs],
  );

  const runOn = useCallback(
    async (nextText: string, plan: Plan, defaulted: readonly Defaulted[], chosenPool: string) => {
      const shown = plan.kind === "script" && plan.script.template === undefined ? { text: nextText, script: plan.script, defaulted } : null;
      await runAs(nextText, plan, defaulted, chosenPool, shown);
    },
    [runAs],
  );

  const open = useCallback((tested: Tested) => {
    runToken.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setTextState(tested.text);
    setCurrent(tested);
    setPool(tested.result.token.pool.address);
    setRun({ status: "idle" });
    setPickerOpen(false);
  }, []);

  const reset = useCallback(() => {
    runToken.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setTextState("");
    setCurrent(null);
    setPool(null);
    setRun({ status: "idle" });
    setPickerOpen(false);
  }, []);

  const dismiss = useCallback(() => setRun({ status: "idle" }), []);

  const cancel = useCallback(() => {
    runToken.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setRun({ status: "idle" });
  }, []);

  const retry = useCallback(() => {
    void lastAttempt.current?.();
  }, []);
  return {
    text,
    parsed,
    completion,
    current,
    run,
    script,
    pickerOpen,
    pool,
    now,
    setText: setTextState,
    setPool,
    setPickerOpen,
    runSentence,
    runScript,
    runOn,
    open,
    reset,
    dismiss,
    cancel,
    retry,
  };
}
