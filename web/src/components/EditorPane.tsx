import { lazy, Suspense, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, BookOpen } from "lucide-react";
import type { Progress } from "../../../src/core/api";
import type { TokenCandidate } from "../../../src/core/result";
import type { ScriptPlace } from "../../../src/script/error";
import { periodChoices } from "../describe";
import { STARTERS, onTimeframe, staleDescription, starterDraft, starterShown, type EditorDraft } from "../editor/draft";
import { statusOf } from "../editor/problem";
import type { DataSource } from "../data/source";
import { useDebounced } from "../useDebounced";
import { useResource, type Resource } from "../useResource";
import { AUTHORS } from "./Authorship";
import { ProgressSteps } from "./ProgressSteps";
import { PeriodValue, SizeValue, TimeframeValue } from "./RunSettings";
import { TokenBlock } from "./TokenBlock";

const CodeEditor = lazy(() => import("../editor/lazy").then((m) => ({ default: m.CodeEditor })));
const Reference = lazy(() => import("../editor/lazy").then((m) => ({ default: m.Reference })));

const SEARCH_DEBOUNCE_MS = 400;
/** The key that pairs with Enter to run, as this machine's keyboard names it. */
const COMMAND = typeof navigator === "undefined" ? "Ctrl" : /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

interface Props {
  readonly source: DataSource;
  readonly draft: EditorDraft;
  /** The failure of the last run from this draft, or of the draft itself when it cannot run. Null when none. */
  readonly problem: ScriptPlace | null;
  readonly running: boolean;
  readonly steps: readonly Progress[];
  readonly referenceOpen: boolean;
  readonly onChange: (draft: EditorDraft) => void;
  readonly onRun: () => void;
  readonly onCancel: () => void;
  readonly onBack: () => void;
  readonly onToggleReference: () => void;
}

/** The code editor page: the program on a dark stage, what it runs on beside it, and the guide as a reference. */
export function EditorPane({ source, draft, problem, running, steps, referenceOpen, onChange, onRun, onCancel, onBack, onToggleReference }: Props) {
  const id = useId();
  const now = useMemo(() => new Date(), []);
  const [pickerOpen, setPickerOpen] = useState(false);
  const searchFor = useDebounced(draft.token, SEARCH_DEBOUNCE_MS);
  const found = useResource((): Promise<readonly TokenCandidate[]> => (draft.token.trim() === "" ? Promise.resolve([]) : source.searchTokens(draft.token.trim())), [searchFor, source]);
  // Until the search catches up with what was typed, the token is still being looked up.
  const candidates: Resource<readonly TokenCandidate[]> = searchFor === draft.token ? found : { status: "loading", retry: found.retry };
  const token = draft.token.trim();
  const origin = draft.origin;
  const starter = starterShown(draft);
  // The line under the title says where the program came from, and offers the starters while it is untouched.
  const originLine: ReactNode =
    origin.kind === "fork" ? (
      <>Forked from {AUTHORS[origin.author].fork}</>
    ) : starter === null ? (
      origin.kind === "blank" ? "Started from an empty program" : `Started from the ${origin.name} example`
    ) : (
      <>
        Start from{" "}
        <select
          className="origin-select"
          aria-label="Starter program"
          value={starter.name}
          onChange={(e) => {
            const next = STARTERS.find((s) => s.name === e.target.value);
            if (next !== undefined) onChange(starterDraft(next));
          }}
        >
          {STARTERS.map((s) => (<option key={s.name} value={s.name}>{s.label}</option>))}
        </select>
      </>
    );
  const status: ReactNode = problem === null ? (
    "Type t. for the toolkit"
  ) : (
    <>
      <AlertTriangle size={13} aria-hidden="true" />
      {statusOf(problem)}
    </>
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter" || (!e.metaKey && !e.ctrlKey)) return;
    e.preventDefault();
    if (!running) onRun();
  };

  return (
    <div className="editor-pane" onKeyDown={onKeyDown}>
      <div className="editbar">
        <button type="button" className="btn quiet" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />Back
        </button>
        <div className="edit-title">
          <h1>{origin.kind === "fork" ? "Edit the program" : "Write a program"}</h1>
          <p className="edit-origin">{originLine}</p>
        </div>
        <div className="edit-actions">
          <button type="button" className="btn quiet" aria-pressed={referenceOpen} onClick={onToggleReference}>
            <BookOpen size={14} aria-hidden="true" />Reference
          </button>
          <button type="button" className="run edit-run" disabled={running} onClick={onRun}>
            {running ? "Running" : "Run"}
            {!running && <span className="run-key">{COMMAND} Enter</span>}
          </button>
        </div>
      </div>
      <div className="editlab">
        <div className="left edit-left">
          <section className="card compact edit-settings" aria-label="What it runs on">
            <label className="field-label" htmlFor={`${id}-token`}>Token</label>
            <input
              id={`${id}-token`}
              className="tok-input"
              value={draft.token}
              placeholder="Symbol, name or mint"
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              onChange={(e) => onChange({ ...draft, token: e.target.value, pool: null })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) e.currentTarget.blur();
              }}
            />
            {token !== "" && (
              <TokenBlock
                token={token}
                candidates={candidates}
                pool={draft.pool}
                pickerOpen={pickerOpen}
                locked={false}
                examples={source.examples}
                kind={source.kind}
                now={now}
                onPool={(address) => onChange({ ...draft, pool: address })}
                onPicker={setPickerOpen}
                onSwap={(symbol) => onChange({ ...draft, token: symbol, pool: null })}
              />
            )}
            <dl className="edit-facts">
              <div>
                <dt>Spends</dt>
                <dd><SizeValue size={draft.size} onChange={(size) => onChange({ ...draft, size })} /> on each buy</dd>
              </div>
              <div>
                <dt>Period</dt>
                <dd><PeriodValue period={draft.period} choices={periodChoices(draft.timeframe, draft.period)} onChange={(period) => onChange({ ...draft, period })} /></dd>
              </div>
              <div>
                <dt>Bars</dt>
                <dd><TimeframeValue timeframe={draft.timeframe} onChange={(timeframe) => onChange(onTimeframe(draft, timeframe))} /></dd>
              </div>
            </dl>
            <label className="field-label" htmlFor={`${id}-about`}>What it does</label>
            <textarea
              id={`${id}-about`}
              className="about"
              rows={4}
              value={draft.description}
              placeholder="One sentence per line. It names the run in your history and on a shared link."
              onChange={(e) => onChange({ ...draft, description: e.target.value })}
            />
            {staleDescription(draft) && <p className="edit-hint">This still describes the code you started from.</p>}
          </section>
          {referenceOpen && (
            <Suspense fallback={null}>
              <Reference onClose={onToggleReference} />
            </Suspense>
          )}
        </div>
        <section className="editor-stage" aria-label="The program">
          {running && <ProgressSteps title="Testing the program" steps={steps} onCancel={onCancel} />}
          {/* The editor stays mounted under a run, so the caret, the scroll and the undo history survive it. */}
          <div className="editor-body" hidden={running}>
            <Suspense fallback={<pre className="editor-fallback" aria-busy="true">{draft.code}</pre>}>
              <CodeEditor value={draft.code} onChange={(code) => onChange({ ...draft, code })} problem={problem} status={status} active={!running} />
            </Suspense>
          </div>
        </section>
      </div>
    </div>
  );
}
