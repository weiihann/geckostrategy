/** The lab's state: the sentence, its parse, the one current run, and the run in flight. */
import { useCallback, useMemo, useRef, useState } from "react";
import type { Progress, ProgressStep } from "../../src/core/api";
import type { ParseResult } from "../../src/core/parse";
import { complete } from "../../src/core/strategy";
import { parseStrategy } from "../../src/parse";
import type { Completion } from "../../src/core/strategy";
import type { RunError, RunResult } from "../../src/core/result";
import type { DataSource } from "./data/source";

/** A finished run and the sentence that made it. A run carries no sentence, so the lab keeps it alongside. */
export interface Tested {
  readonly text: string;
  readonly result: RunResult;
}

/** `steps` is the progress so far of the run in flight. */
export type RunState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly steps: readonly Progress[] }
  | { readonly status: "error"; readonly error: RunError };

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
  readonly completion: Completion;
  /** The last run that finished. A new run replaces it once it finishes; a failed one leaves it. */
  readonly current: Tested | null;
  readonly run: RunState;
  readonly pickerOpen: boolean;
  readonly pool: string | null;
  readonly now: Date;
  readonly canRun: boolean;
  setText(text: string): void;
  setPool(pool: string | null): void;
  setPickerOpen(open: boolean): void;
  /** Runs a sentence on the pool, and makes it the current run once it finishes. */
  runText(text: string, pool: string): Promise<void>;
  dismissError(): void;
}

/** `restored` is a run reopened from the lab URL: its sentence goes back in the composer and it becomes the current run. */
export function useLab(source: DataSource, restored: Tested | null): Lab {
  const now = useMemo(() => new Date(), []);
  const [text, setTextState] = useState(restored?.text ?? "");
  const parsed = useMemo(() => parseStrategy(text, { now }), [text, now]);
  const completion = useMemo(() => complete(parsed.draft), [parsed]);
  const canRun = parsed.refusals.length === 0 && parsed.questions.length === 0 && completion.ok;

  const [current, setCurrent] = useState<Tested | null>(restored);
  const [run, setRun] = useState<RunState>({ status: "idle" });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pool, setPool] = useState<string | null>(restored?.result.token.pool.address ?? null);
  const runToken = useRef(0);

  const runText = useCallback(
    async (nextText: string, chosenPool: string) => {
      const p = parseStrategy(nextText, { now });
      const c = complete(p.draft);
      if (!c.ok || p.refusals.length > 0 || p.questions.length > 0) return;
      // The sentence is the source of truth: whatever runs is what the composer and card show.
      setTextState(nextText);
      setRun({ status: "running", steps: [] });
      setPickerOpen(false);
      const token = ++runToken.current;
      const candidates = await source.searchTokens(c.strategy.token);
      const chosen = candidates.find((k) => k.pool.address === chosenPool) ?? candidates[0];
      if (token !== runToken.current) return;
      if (!chosen) {
        setRun({ status: "error", error: { code: "token_not_found", message: source.kind === "demo" ? `${c.strategy.token} isn't in this demo. The card lists the tokens it ships with.` : `CoinGecko has no Solana pool for ${c.strategy.token}.` } });
        return;
      }
      const outcome = await source.run({ strategy: c.strategy, defaulted: c.defaulted, pool: chosen.pool.address }, (progress) => {
        if (token !== runToken.current) return;
        setRun((r) => (r.status === "running" ? { ...r, steps: upsert(r.steps, progress) } : r));
      });
      if (token !== runToken.current) return;
      if (outcome.ok) {
        setCurrent({ text: nextText, result: outcome.result });
        setRun({ status: "idle" });
      } else {
        setRun({ status: "error", error: outcome.error });
      }
    },
    [source, now],
  );

  const dismissError = useCallback(() => setRun({ status: "idle" }), []);

  return {
    text,
    parsed,
    completion,
    canRun,
    current,
    run,
    pickerOpen,
    pool,
    now,
    setText: setTextState,
    setPool,
    setPickerOpen,
    runText,
    dismissError,
  };
}
