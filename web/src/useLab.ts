/** The lab's state: the sentence, its parse, how Run treats it, the one current run, and the run in flight. */
import { useCallback, useMemo, useRef, useState } from "react";
import type { Progress, ProgressStep } from "../../src/core/api";
import type { ParseResult } from "../../src/core/parse";
import { parseStrategy } from "../../src/parse";
import { completePlan, type PlanCompletion } from "../../src/script/templates";
import type { Defaulted, Plan, Script } from "../../src/core/strategy";
import type { RunError, RunOutcome, RunResult } from "../../src/core/result";
import type { DataSource } from "./data/source";
import type { AgentSettings } from "./agent/key";
import { writeScript } from "./agent/write";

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

/** `cannot` is Claude saying the data can't test the idea. It is an answer, not a failure. */
export type Problem =
  | { readonly kind: "run"; readonly error: RunError }
  | { readonly kind: "model"; readonly message: string }
  | { readonly kind: "cannot"; readonly text: string };

/** `steps` is the progress so far of the run in flight. `script` is the script it runs, once one exists. */
export type RunState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly title: string; readonly steps: readonly Progress[]; readonly script: ShownScript | null }
  | { readonly status: "problem"; readonly problem: Problem; readonly script: ShownScript | null };

/**
 * What Run does with the sentence. A rule or an indicator template the parser can run, runs with no key, even with
 * words it skipped, which `unread` names for the card's hint. A refused part, or a sentence it can't finish, goes to
 * Claude as a script, or asks for a key first. A finished sentence with an open question waits for the answer.
 */
export type Route =
  | { readonly kind: "plan"; readonly plan: Plan; readonly defaulted: readonly Defaulted[]; readonly unread: readonly string[] }
  | { readonly kind: "write" }
  | { readonly kind: "key" }
  | { readonly kind: "wait" };

export function routeOf(text: string, parsed: ParseResult, completion: PlanCompletion, hasKey: boolean): Route {
  if (text.trim() === "") return { kind: "wait" };
  if (parsed.refusals.length > 0 || !completion.ok) return { kind: hasKey ? "write" : "key" };
  if (parsed.questions.length > 0) return { kind: "wait" };
  return { kind: "plan", plan: completion.plan, defaulted: completion.defaulted, unread: parsed.unread.map((u) => text.slice(u.start, u.end)) };
}

const STEP_ORDER: readonly ProgressStep[] = ["write", "fix", "token", "candles", "zoom", "costs", "simulate"];

/** A fix starts the run over, so the steps of the run that failed leave the list. */
function upsert(steps: readonly Progress[], p: Progress): Progress[] {
  const next = p.step === "fix" ? steps.filter((s) => s.step === "write") : [...steps];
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
  /** Runs a sentence the parser reads whole, a rule or a template, and makes it the current run once it finishes. */
  runSentence(text: string, pool: string | null): Promise<void>;
  /** Runs a script as it is, with no model call: an example, or the shown script with a new size, period or pool. */
  runScript(shown: ShownScript, pool: string | null): Promise<void>;
  /** Has Claude write a script for the sentence, then runs it, repairing it up to twice. */
  write(text: string, settings: AgentSettings & { readonly key: string }, pool: string | null): Promise<void>;
  dismiss(): void;
}

/** `restored` is a run reopened from the lab URL: its sentence goes back in the composer and it becomes the current run. */
export function useLab(source: DataSource, restored: Tested | null): Lab {
  const now = useMemo(() => new Date(), []);
  const [text, setTextState] = useState(restored?.text ?? "");
  const parsed = useMemo(() => parseStrategy(text, { now }), [text, now]);
  const completion = useMemo(() => completePlan(parsed.draft, parsed.assumed), [parsed]);

  const [current, setCurrent] = useState<Tested | null>(restored);
  const [run, setRun] = useState<RunState>({ status: "idle" });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pool, setPool] = useState<string | null>(restored?.result.token.pool.address ?? null);
  const runToken = useRef(0);
  const inFlight = useRef<AbortController | null>(null);

  const script = useMemo((): ShownScript | null => {
    const shown = run.status !== "idle" && run.script !== null
      ? run.script
      : current?.result.plan.kind === "script" && current.result.plan.script.template === undefined
        ? { text: current.text, script: current.result.plan.script, defaulted: current.result.defaulted }
        : null;
    return shown !== null && shown.text === text ? shown : null;
  }, [run, current, text]);

  /** Starts a run, ending any in flight, and returns its token. A later run's token makes this one stale. */
  const begin = useCallback((nextText: string, title: string, shown: ShownScript | null): number => {
    inFlight.current?.abort();
    inFlight.current = new AbortController();
    setTextState(nextText);
    setRun({ status: "running", title, steps: [], script: shown });
    setPickerOpen(false);
    return ++runToken.current;
  }, []);

  const progressFor = useCallback((token: number) => (progress: Progress) => {
    if (token !== runToken.current) return;
    setRun((r) => (r.status === "running" ? { ...r, steps: upsert(r.steps, progress) } : r));
  }, []);

  /** Finds the token's pool, keeping the trader's pick when it prices that token, then runs the plan on it. */
  const runPlan = useCallback(
    async (plan: Plan, defaulted: readonly Defaulted[], preferred: string | null, onProgress: (p: Progress) => void): Promise<RunOutcome> => {
      const name = plan.kind === "rule" ? plan.strategy.token : plan.script.token;
      const candidates = await source.searchTokens(name);
      const chosen = candidates.find((k) => k.pool.address === preferred) ?? candidates[0];
      if (!chosen) {
        const message = source.kind === "demo" ? `${name} isn't in this demo.` : `CoinGecko has no Solana pool for ${name}.`;
        return { ok: false, error: { code: "token_not_found", message } };
      }
      return source.run({ plan, defaulted, pool: chosen.pool.address }, onProgress);
    },
    [source],
  );

  const settle = useCallback((token: number, nextText: string, outcome: RunOutcome, shown: ShownScript | null) => {
    if (token !== runToken.current) return;
    if (outcome.ok) {
      setCurrent({ text: nextText, result: outcome.result });
      setRun({ status: "idle" });
    } else {
      setRun({ status: "problem", problem: { kind: "run", error: outcome.error }, script: shown });
    }
  }, []);

  const runSentence = useCallback(
    async (nextText: string, chosenPool: string | null) => {
      const p = parseStrategy(nextText, { now });
      const r = routeOf(nextText, p, completePlan(p.draft, p.assumed), false);
      if (r.kind !== "plan") return;
      // The sentence is the source of truth: whatever runs is what the composer and card show.
      const token = begin(nextText, "Testing the rule", null);
      const outcome = await runPlan(r.plan, r.defaulted, chosenPool, progressFor(token));
      settle(token, nextText, outcome, null);
    },
    [now, begin, runPlan, progressFor, settle],
  );

  const runScript = useCallback(
    async (shown: ShownScript, preferred: string | null) => {
      const token = begin(shown.text, "Testing the script", shown);
      const outcome = await runPlan({ kind: "script", script: shown.script }, shown.defaulted, preferred, progressFor(token));
      settle(token, shown.text, outcome, shown);
    },
    [begin, runPlan, progressFor, settle],
  );

  const write = useCallback(
    async (nextText: string, settings: AgentSettings & { readonly key: string }, preferred: string | null) => {
      const token = begin(nextText, "Claude is writing a script", null);
      const onProgress = progressFor(token);
      const written = await writeScript({
        sentence: nextText,
        settings,
        fetch: (url, init) => fetch(url, init),
        onProgress,
        ...(inFlight.current ? { signal: inFlight.current.signal } : {}),
        run: (s, defaulted) => {
          const shown = { text: nextText, script: s, defaulted };
          if (token === runToken.current) setRun((r) => (r.status === "running" ? { ...r, title: "Testing the script Claude wrote", script: shown } : r));
          return runPlan({ kind: "script", script: s }, defaulted, preferred, onProgress);
        },
      });
      if (token !== runToken.current) return;
      switch (written.kind) {
        case "ran": return settle(token, nextText, written.outcome, { text: nextText, script: written.script, defaulted: written.defaulted });
        case "cannot": return setRun({ status: "problem", problem: { kind: "cannot", text: written.text }, script: null });
        case "failed": return setRun({ status: "problem", problem: { kind: "model", message: written.message }, script: null });
      }
    },
    [begin, progressFor, runPlan, settle],
  );

  const dismiss = useCallback(() => setRun({ status: "idle" }), []);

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
    write,
    dismiss,
  };
}
