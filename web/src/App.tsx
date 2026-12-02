/** The app: composer on top, the strategy card on the left, the stage on the right. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { KeyRound, Sparkles } from "lucide-react";
import type { RunError, TokenCandidate } from "../../src/core/result";
import { DEFAULT_PERIOD } from "../../src/core/strategy";
import type { Defaulted, Period, Script } from "../../src/core/strategy";
import { setValue } from "../../src/parse";
import { EXAMPLE_SCRIPTS, type ExampleScript } from "../../src/script/examples";
import type { DataSource } from "./data/source";
import { routeOf, useLab, type Problem, type Tested } from "./useLab";
import { useAgentSettings, type ModelId } from "./agent/key";
import { labUrl } from "./labUrl";
import { useResource, type Resource } from "./useResource";
import { levelsOf, undrawn } from "./levels";
import { periodShort } from "./describe";
import { Gecko } from "./Gecko";
import { Composer } from "./components/Composer";
import { StrategyCard } from "./components/StrategyCard";
import { ScriptCard, isExampleScript } from "./components/ScriptCard";
import { KeyDialog } from "./components/KeyDialog";
import { PreviewStage } from "./components/PreviewStage";
import { ProgressSteps } from "./components/ProgressSteps";
import { ResultView } from "./components/ResultView";
import { Credit } from "./components/Credit";

type Phase = "empty" | "typing" | "running" | "result" | "problem";

const ERROR_COPY: Record<RunError["code"], (e: RunError) => string> = {
  token_not_found: (e) => e.message,
  no_data: (e) => e.message,
  pool_mismatch: () => "That pool doesn't trade the token. Pick another pool on the card.",
  invalid_strategy: (e) => e.message,
  upstream: () => "CoinGecko didn't answer. Try again in a moment.",
  rate_limited: (e) => e.message,
  script_error: (e) => e.message,
};

function Header({ kind, hasKey, onKey }: { kind: "demo" | "live"; hasKey: boolean; onKey: () => void }) {
  return (
    <header className="top">
      <a className="brand" href="/" onClick={(e) => { e.preventDefault(); location.href = "/"; }}>
        <Gecko size={22} />
        GeckoStrategy
      </a>
      <span className="top-r">
        {kind === "demo" && <span className="badge demo">Demo data</span>}
        <button type="button" className={hasKey ? "keybtn set" : "keybtn"} onClick={onKey}>
          <KeyRound size={14} aria-hidden="true" />{hasKey ? "Claude key set" : "Add Claude key"}
        </button>
      </span>
    </header>
  );
}

/** What went wrong, or what Claude said the data can't test, with the way back to the idea. */
function ProblemStage({ problem, onBack, onKey }: { problem: Problem; onBack: () => void; onKey: () => void }) {
  const [title, body]: [string, string] =
    problem.kind === "cannot" ? ["The data can't test this", problem.text]
    : problem.kind === "model" ? ["Claude couldn't write this", problem.message]
    : [problem.error.code === "script_error" ? "The script failed" : "Couldn't run this", ERROR_COPY[problem.error.code](problem.error)];
  return (
    <section className={problem.kind === "cannot" ? "stage calm" : "stage error"} role={problem.kind === "cannot" ? "status" : "alert"}>
      <div className="stage-body">
        <div className="stage-message">
          <b>{title}</b>
          <span>{body}</span>
          <span className="stage-actions">
            <button type="button" className="btn" onClick={onBack}>Back to the idea</button>
            {problem.kind === "model" && <button type="button" className="btn" onClick={onKey}>Key settings</button>}
          </span>
        </div>
      </div>
    </section>
  );
}

const SEARCH_DEBOUNCE_MS = 400;

/** `value`, once it has held still for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}

interface Props {
  readonly source: DataSource;
  /** A run reopened from the lab URL, or null for a fresh lab. */
  readonly restored: Tested | null;
}

export function App({ source, restored }: Props) {
  const lab = useLab(source, restored);
  const agent = useAgentSettings();
  const [dialog, setDialog] = useState<"settings" | "needed" | null>(null);
  const { parsed, completion } = lab;
  const shown = lab.script;
  const token = shown ? shown.script.token : parsed.draft.token;
  const key = agent.settings.key;
  const route = useMemo(() => routeOf(lab.text, parsed, completion, key !== null), [lab.text, parsed, completion, key]);

  // A cold lookup costs CoinGecko credits on the live server, so the symbol is searched once typing pauses, not per keystroke.
  const searchFor = useDebounced(token, SEARCH_DEBOUNCE_MS);
  const found = useResource((): Promise<readonly TokenCandidate[]> => (searchFor === null ? Promise.resolve([]) : source.searchTokens(searchFor)), [searchFor, source]);
  const candidates: Resource<readonly TokenCandidate[]> = searchFor === token ? found : { status: "loading", retry: found.retry };
  useEffect(() => {
    if (candidates.status !== "ready") return;
    if (!candidates.data.some((k) => k.pool.address === lab.pool)) lab.setPool(candidates.data[0]?.pool.address ?? null);
  }, [candidates, lab]);

  const periodKey = JSON.stringify(parsed.draft.period ?? DEFAULT_PERIOD);
  const period = useMemo((): Period => JSON.parse(periodKey), [periodKey]);
  const pool = lab.pool;
  const preview = useResource((): Promise<readonly (readonly [number, number, number, number, number, number])[]> => (pool ? source.preview(pool, period) : Promise.resolve([])), [pool, period, source]);

  const draft = parsed.draft;
  const selected = candidates.status === "ready" ? candidates.data.find((k) => k.pool.address === pool) ?? candidates.data[0] : undefined;
  // The engine fills an "at the start" buy at the first candle's close, so the preview draws percent exits from there too.
  const firstClose = preview.status === "ready" ? preview.data[0]?.[4] ?? null : null;
  const entryPrice = draft.entry?.type === "price" ? draft.entry.usd : draft.entry?.type === "at_start" ? firstClose : null;
  const supply = selected?.supply ? selected.supply.circulating ?? selected.supply.total : null;
  const levels = useMemo(() => levelsOf(draft, { entryPrice, supply }), [draft, entryPrice, supply]);
  const notDrawn = useMemo(() => undrawn(draft, { entryPrice, supply }), [draft, entryPrice, supply]);
  const unknown = token !== null && candidates.status === "ready" && candidates.data.length === 0;
  const unknownNote = unknown && token !== null ? (source.kind === "demo" ? `${token} isn't in this demo. Pick a token it ships with.` : `CoinGecko has no Solana pool for ${token}. Check the symbol or paste the mint address.`) : null;

  const scriptNote = shown ? null : route.kind === "write" ? "Claude can write this as a script, and the same engine tests it. Press Run." : route.kind === "key" ? "Claude can write this as a script with your Anthropic key. Press Run to add one." : null;
  const blocked = scriptNote ?? (route.kind === "wait" ? "Run waits for the question on the card." : null);
  const canRule = route.kind === "rule" && pool !== null;
  const canRun = shown !== null || canRule || route.kind === "write" || route.kind === "key";
  const status =
    shown ? { text: isExampleScript(shown.script) ? "Example script · Enter to run it again" : "Claude wrote this as a script · Enter to run it again", bad: false }
    : route.kind === "write" ? { text: "The parser can't run this as a rule. Claude will write it as a script · Enter to run", bad: false }
    : route.kind === "key" ? { text: "The parser can't run this as a rule. Add an Anthropic key and Claude writes it as a script.", bad: true }
    : unknownNote ? { text: unknownNote, bad: false }
    : null;

  const phase: Phase = lab.run.status === "problem" ? "problem" : lab.run.status === "running" ? "running" : lab.current ? "result" : lab.text.trim() === "" ? "empty" : "typing";

  const write = useCallback(() => {
    if (key === null) { setDialog("needed"); return; }
    void lab.write(lab.text, { key, model: agent.settings.model }, pool);
  }, [key, agent.settings.model, lab, pool]);

  const runNow = useCallback(() => {
    if (shown) { void lab.runScript(shown, pool); return; }
    if (route.kind === "write" || route.kind === "key") { write(); return; }
    if (route.kind === "rule" && pool) void lab.runRule(lab.text, pool);
  }, [shown, route, write, lab, pool]);

  const skipped = !shown && route.kind === "rule" ? route.unread : [];
  const cardHint: ReactNode = scriptNote ? (
    <p className="script-note"><Sparkles size={14} aria-hidden="true" />{scriptNote}</p>
  ) : skipped.length > 0 ? (
    <p className="script-note quiet">
      I skipped {skipped.map((w) => `"${w}"`).join(", ")}, and the rule runs without {skipped.length === 1 ? "it" : "them"}.
      {key !== null && <> <button type="button" className="linkbtn" onClick={write}>Write with Claude</button> to use every word.</>}
    </p>
  ) : null;

  const onEditValue = useCallback((path: string, value: string) => {
    const next = setValue(lab.text, parsed, path, value);
    if (phase === "result" && lab.current !== null && lab.text === lab.current.text && pool) void lab.runRule(next, pool);
    else lab.setText(next);
  }, [lab, parsed, phase, pool]);

  const onScriptChange = useCallback((script: Script, cleared: Defaulted | null) => {
    if (!shown) return;
    void lab.runScript({ text: shown.text, script, defaulted: shown.defaulted.filter((d) => d !== cleared) }, pool);
  }, [lab, shown, pool]);

  const onScriptPool = useCallback((address: string) => {
    lab.setPool(address);
    if (shown) void lab.runScript(shown, address);
  }, [lab, shown]);

  const onExample = useCallback((text: string) => {
    lab.setText(text);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("textarea.input")?.focus());
  }, [lab]);

  const onScriptExample = useCallback((example: ExampleScript) => {
    void lab.runScript({ text: example.prompt, script: example.script, defaulted: [] }, null);
  }, [lab]);

  const onSaveKey = useCallback((nextKey: string, model: ModelId) => {
    agent.save(nextKey, model);
    const resume = dialog === "needed";
    setDialog(null);
    if (resume) void lab.write(lab.text, { key: nextKey, model }, pool);
  }, [agent, dialog, lab, pool]);

  // A finished run gets the page's attention.
  const resultRef = useRef<HTMLDivElement>(null);
  const prevPhase = useRef<Phase>(phase);
  useEffect(() => {
    if (phase === "result" && prevPhase.current === "running") resultRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    prevPhase.current = phase;
  }, [phase]);

  useEffect(() => {
    const tested = lab.current;
    if (phase !== "result" || !tested) return;
    const url = labUrl(tested.result.id, tested.text);
    if (`${location.pathname}${location.search}` !== url) history.replaceState(null, "", url);
  }, [phase, lab.current]);

  const tested = lab.current !== null && lab.current.text === lab.text;

  return (
    <div className="app" data-phase={phase}>
      <Header kind={source.kind} hasKey={key !== null} onKey={() => setDialog("settings")} />
      <KeyDialog
        open={dialog !== null}
        reason={dialog ?? "settings"}
        settings={agent.settings}
        onSave={onSaveKey}
        onRemove={() => { agent.remove(); setDialog(null); }}
        onClose={() => setDialog(null)}
      />
      <main className="page">
        <Composer
          value={lab.text}
          parsed={parsed}
          canRun={canRun}
          status={status}
          plain={shown !== null}
          hero={phase === "empty"}
          examples={source.examples}
          scriptExamples={EXAMPLE_SCRIPTS.slice(0, 4)}
          onChange={lab.setText}
          onRun={runNow}
          onWrite={key === null ? null : write}
          onExample={onExample}
          onScriptExample={onScriptExample}
        />
        {phase !== "empty" && (
          <div className="lab">
            <div className="left">
              {shown ? (
                <ScriptCard
                  shown={shown}
                  candidates={candidates}
                  pool={pool}
                  pickerOpen={lab.pickerOpen}
                  examples={source.examples}
                  kind={source.kind}
                  compact={phase === "result"}
                  tested={tested && lab.current?.result.plan.kind === "script"}
                  now={lab.now}
                  onPool={onScriptPool}
                  onPicker={lab.setPickerOpen}
                  onChange={onScriptChange}
                />
              ) : (
                <StrategyCard
                  parsed={parsed}
                  candidates={candidates}
                  pool={pool}
                  pickerOpen={lab.pickerOpen}
                  examples={source.examples}
                  kind={source.kind}
                  compact={phase === "result"}
                  tested={tested}
                  now={lab.now}
                  onPool={lab.setPool}
                  onPicker={lab.setPickerOpen}
                  onEditValue={onEditValue}
                  hint={cardHint}
                />
              )}
            </div>
            <div className="right" ref={resultRef}>
              {phase === "typing" && (
                <PreviewStage
                  symbol={selected?.symbol ?? token}
                  periodLabel={periodShort(period)}
                  candles={token !== null && pool !== null ? preview : null}
                  levels={levels}
                  undrawn={notDrawn}
                  blocked={blocked}
                  note={unknown ? (source.kind === "demo"
                    ? { title: `${token} isn't in this demo`, body: "The demo ships a fixed set of tokens, so there is no history to draw. Swap in one from the card and your levels appear here." }
                    : { title: `No Solana pool for ${token}`, body: "CoinGecko found no pool for that symbol or address, so there is no history to draw. Check the spelling, or paste the mint address." })
                    : candidates.status === "error" ? { title: `Couldn't look up ${token ?? "the token"}`, body: candidates.error.message } : null}
                  canRun={canRule}
                />
              )}
              {phase === "running" && lab.run.status === "running" && (
                <ProgressSteps title={lab.run.title} steps={lab.run.steps} />
              )}
              {phase === "problem" && lab.run.status === "problem" && (
                <ProblemStage problem={lab.run.problem} onBack={lab.dismiss} onKey={() => setDialog("settings")} />
              )}
              {phase === "result" && lab.current && (
                <ResultView result={lab.current.result} playKey={lab.current.result.id} />
              )}
            </div>
          </div>
        )}
        {phase !== "empty" && (
          <footer className="foot">
            <span><Credit kind="data" /> on every price and candle. <Credit kind="computed" /> on every fill, fee, impact and return.</span>
            {source.kind === "demo" && <span className="dim">The demo runs the real engine in this browser on CoinGecko candles bundled at build time. Timing is hourly. A run prices impact from the pool's liquidity. Only a fixed set of tokens is bundled.</span>}
            {key !== null && <span className="dim">Claude runs on your Anthropic key, straight from this browser to api.anthropic.com.</span>}
          </footer>
        )}
      </main>
    </div>
  );
}
