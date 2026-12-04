import { useCallback, useMemo, useRef, useState } from "react";
import type { Progress, ProgressStep } from "../../src/core/api";
import type { ParseResult } from "../../src/core/parse";
import { parseStrategy } from "../../src/parse";
import { completePlan, type PlanCompletion } from "../../src/script/templates";
import { planBasics, type CopyAsk, type Defaulted, type Plan, type Script } from "../../src/core/strategy";
import { presentBaseline } from "../../src/engine";
import type { RunError, RunOutcome, RunResult } from "../../src/core/result";
import type { DataSource } from "./data/source";
import { readBaseline, writeBaseline } from "./history";

/** A finished run and the sentence that made it. A run carries no sentence, so the lab keeps it alongside. */
export interface Tested {
  readonly text: string;
  readonly result: RunResult;
}

/** A pinned run held as the reference for comparing later variants on the same pool and period. */
export interface PinnedBaseline {
  readonly runId: string;
  readonly sentence: string;
  readonly symbol: string;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly poolName: string;
  readonly period: { readonly from: number; readonly to: number };
  readonly pnlPct: number;
  readonly maxDrawdownPct: number;
  readonly trades: number;
  readonly costsUsd: number;
  readonly beatPct: number | null;
  readonly equity: readonly (readonly [number, number])[];
}

export type DeltaTone = "better" | "worse" | "neutral";

export interface MetricDelta {
  readonly baseline: number;
  readonly candidate: number;
  readonly delta: number;
  readonly tone: DeltaTone;
}

export type BaselineMismatchReason = "token" | "pool" | "period" | "token_and_period" | "pool_and_period";

export type BaselineComparison =
  | {
      readonly kind: "ready";
      readonly baseline: PinnedBaseline;
      readonly netReturnPct: MetricDelta;
      readonly drawdownDepthPct: MetricDelta;
      readonly trades: MetricDelta;
      readonly costsUsd: MetricDelta;
      readonly beatPct: MetricDelta | null;
    }
  | {
      readonly kind: "mismatch";
      readonly baseline: PinnedBaseline;
      readonly reason: BaselineMismatchReason;
    };

const MAX_BASELINE_EQUITY = 2_200;

function compactEquity(points: readonly (readonly [number, number])[]): readonly (readonly [number, number])[] {
  if (points.length <= MAX_BASELINE_EQUITY) return points.map(([ts, v]) => [ts, v]);
  const stride = Math.ceil((points.length - 1) / (MAX_BASELINE_EQUITY - 1));
  const out: (readonly [number, number])[] = [];
  for (let i = 0; i < points.length; i += stride) {
    const p = points[i]!;
    out.push([p[0], p[1]]);
  }
  const last = points[points.length - 1]!;
  if (out[out.length - 1]?.[0] !== last[0]) out.push([last[0], last[1]]);
  return out;
}

function visibleBeatPct(result: RunResult): number | null {
  const closed = result.trades.filter((t) => !t.open).length;
  return presentBaseline(result.baseline, closed) === null ? null : (result.baseline?.beatPct ?? null);
}

export function baselineFromTested(tested: Tested): PinnedBaseline {
  const { result } = tested;
  const m = result.metrics;
  return {
    runId: result.id,
    sentence: tested.text,
    symbol: result.token.symbol,
    tokenAddress: result.token.address,
    poolAddress: result.token.pool.address,
    poolName: result.token.pool.name,
    period: { from: result.period.from, to: result.period.to },
    pnlPct: m.pnlPct,
    maxDrawdownPct: m.maxDrawdownPct,
    trades: m.trades,
    costsUsd: m.feesUsd + m.impactUsd,
    beatPct: visibleBeatPct(result),
    equity: compactEquity(result.equity),
  };
}

function higherIsBetter(delta: number, threshold: number): DeltaTone {
  if (delta >= threshold) return "better";
  if (delta <= -threshold) return "worse";
  return "neutral";
}

function lowerIsBetter(delta: number, threshold: number): DeltaTone {
  if (delta <= -threshold) return "better";
  if (delta >= threshold) return "worse";
  return "neutral";
}

/** Compares a candidate run against a pinned baseline, refusing different pools or periods. */
export function compareToBaseline(baseline: PinnedBaseline, candidate: RunResult): BaselineComparison {
  const sameToken = baseline.tokenAddress === candidate.token.address;
  const samePool = baseline.poolAddress === candidate.token.pool.address;
  const samePeriod = baseline.period.from === candidate.period.from && baseline.period.to === candidate.period.to;
  if (!samePool || !samePeriod) {
    const reason: BaselineMismatchReason =
      !sameToken && !samePeriod
        ? "token_and_period"
        : !sameToken
          ? "token"
          : !samePool && !samePeriod
            ? "pool_and_period"
            : !samePool
              ? "pool"
              : "period";
    return { kind: "mismatch", baseline, reason };
  }
  const m = candidate.metrics;
  const netDelta = m.pnlPct - baseline.pnlPct;
  const baseDepth = Math.abs(baseline.maxDrawdownPct);
  const candDepth = Math.abs(m.maxDrawdownPct);
  const ddDelta = candDepth - baseDepth;
  const tradesDelta = m.trades - baseline.trades;
  const candCosts = m.feesUsd + m.impactUsd;
  const costsDelta = candCosts - baseline.costsUsd;
  const candBeat = visibleBeatPct(candidate);
  const beatDelta = baseline.beatPct !== null && candBeat !== null ? candBeat - baseline.beatPct : null;
  return {
    kind: "ready",
    baseline,
    netReturnPct: { baseline: baseline.pnlPct, candidate: m.pnlPct, delta: netDelta, tone: higherIsBetter(netDelta, 0.05) },
    drawdownDepthPct: { baseline: baseDepth, candidate: candDepth, delta: ddDelta, tone: lowerIsBetter(ddDelta, 0.05) },
    trades: { baseline: baseline.trades, candidate: m.trades, delta: tradesDelta, tone: "neutral" },
    costsUsd: { baseline: baseline.costsUsd, candidate: candCosts, delta: costsDelta, tone: lowerIsBetter(costsDelta, 0.005) },
    beatPct:
      beatDelta === null || baseline.beatPct === null || candBeat === null
        ? null
        : { baseline: baseline.beatPct, candidate: candBeat, delta: beatDelta, tone: higherIsBetter(beatDelta, 0.5) },
  };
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

const STEP_ORDER: readonly ProgressStep[] = ["wallet", "token", "candles", "zoom", "costs", "simulate"];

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
  readonly baseline: PinnedBaseline | null;
  setText(text: string): void;
  setPool(pool: string | null): void;
  setPickerOpen(open: boolean): void;
  runSentence(text: string, pool: string | null): Promise<void>;
  /** Runs a script and settles the lab on its outcome. Resolves with that outcome, or with null when a later run or a cancel superseded it. */
  runScript(shown: ShownScript, pool: string | null): Promise<RunOutcome | null>;
  /** Copies a wallet's swaps of one token on the token's deepest pool. The lab's text clears, since a copy has no sentence. */
  runCopy(ask: CopyAsk): Promise<void>;
  open(tested: Tested): void;
  reset(): void;
  dismiss(): void;
  cancel(): void;
  retry(): void;
  /** Runs a plan the page built, as a cohort row's plan on its token, and shows it with `text` in the composer. */
  runOn(text: string, plan: Plan, defaulted: readonly Defaulted[], pool: string): Promise<void>;
  pinBaseline(tested: Tested): void;
  clearBaseline(): void;
  rerunBaseline(): Promise<void>;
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
  const [baseline, setBaseline] = useState<PinnedBaseline | null>(() => readBaseline(source.kind));
  const runToken = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastAttempt = useRef<(() => Promise<unknown>) | null>(null);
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
      const name = planBasics(plan).token;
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

  const settle = useCallback(
    (token: number, nextText: string, outcome: RunOutcome, shown: ShownScript | null, pinOnSettle: boolean) => {
      if (token !== runToken.current) return false;
      abortRef.current = null;
      if (outcome.ok) {
        const tested: Tested = { text: nextText, result: outcome.result };
        setCurrent(tested);
        setPool(outcome.result.token.pool.address);
        setRun({ status: "idle" });
        if (pinOnSettle) {
          const pinned = baselineFromTested(tested);
          setBaseline(pinned);
          writeBaseline(source.kind, pinned);
        }
        onCompleteRef.current?.(tested);
      } else {
        setRun({ status: "problem", error: outcome.error, script: shown });
      }
      return true;
    },
    [source.kind],
  );

  /** Runs a plan and settles the lab on its outcome. `shown` is the program the card shows while it runs, for a script a model wrote. */
  const runAs = useCallback(
    async (nextText: string, plan: Plan, defaulted: readonly Defaulted[], chosenPool: string | null, shown: ShownScript | null, pinOnSettle = false): Promise<RunOutcome | null> => {
      lastAttempt.current = () => runAs(nextText, plan, defaulted, chosenPool, shown, pinOnSettle);
      const { token, signal } = begin(nextText, plan.kind === "rule" ? "Testing the rule" : "Testing the script", shown);
      const outcome = await runPlan(plan, defaulted, chosenPool, progressFor(token), signal).catch((e: unknown): RunOutcome => ({
        ok: false,
        error: { code: "upstream", message: e instanceof Error ? e.message : "The run failed." },
      }));
      return settle(token, nextText, outcome, shown, pinOnSettle) ? outcome : null;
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
    (shown: ShownScript, preferred: string | null) => runAs(shown.text, { kind: "script", script: shown.script }, shown.defaulted, preferred, shown),
    [runAs],
  );

  const runCopy = useCallback(
    async (ask: CopyAsk) => {
      lastAttempt.current = () => runCopy(ask);
      const { token, signal } = begin("", "Copying the wallet", null);
      const outcome = await (async (): Promise<RunOutcome> => {
        const [chosen] = await source.searchTokens(ask.token);
        if (signal.aborted) return { ok: false, error: { code: "upstream", message: "Run cancelled." } };
        if (chosen === undefined) return { ok: false, error: { code: "token_not_found", message: "CoinGecko has no Solana pool for this token." } };
        return source.copy(ask, chosen.pool.address, progressFor(token), signal);
      })().catch((e: unknown): RunOutcome => ({ ok: false, error: { code: "upstream", message: e instanceof Error ? e.message : "The copy failed." } }));
      settle(token, "", outcome, null, false);
    },
    [begin, source, progressFor, settle],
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

  const pinBaseline = useCallback(
    (tested: Tested) => {
      const pinned = baselineFromTested(tested);
      setBaseline(pinned);
      writeBaseline(source.kind, pinned);
    },
    [source.kind],
  );

  const clearBaseline = useCallback(() => {
    setBaseline(null);
    writeBaseline(source.kind, null);
  }, [source.kind]);

  const rerunBaseline = useCallback(async () => {
    if (baseline === null) return;
    const p = parseStrategy(baseline.sentence, { now });
    const r = routeOf(baseline.sentence, p, completePlan(p.draft, p.assumed));
    if (r.kind === "plan") {
      await runAs(baseline.sentence, r.plan, r.defaulted, baseline.poolAddress, null, true);
      return;
    }
    const saved = await source.getRun(baseline.runId);
    if (saved === null) return;
    const shownScript = saved.plan.kind === "script" && saved.plan.script.template === undefined
      ? { text: baseline.sentence, script: saved.plan.script, defaulted: saved.defaulted }
      : null;
    await runAs(baseline.sentence, saved.plan, saved.defaulted, baseline.poolAddress, shownScript, true);
  }, [baseline, now, runAs, source]);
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
    baseline,
    setText: setTextState,
    setPool,
    setPickerOpen,
    runSentence,
    runScript,
    runCopy,
    runOn,
    open,
    reset,
    dismiss,
    cancel,
    retry,
    pinBaseline,
    clearBaseline,
    rerunBaseline,
  };
}
