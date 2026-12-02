import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { KeyRound } from "lucide-react";
import type { RunError, TokenCandidate } from "../../src/core/result";
import { DEFAULT_PERIOD } from "../../src/core/strategy";
import type { Defaulted, Period, Script } from "../../src/core/strategy";
import { setValue } from "../../src/parse";
import { EXAMPLE_SCRIPTS } from "../../src/script/examples";
import type { DataSource } from "./data/source";
import { routeOf, useLab, type Problem, type Tested } from "./useLab";
import { useAgentSettings, type ModelId } from "./agent/key";
import { labUrl } from "./labUrl";
import { useResource, type Resource } from "./useResource";
import { levelsOf, undrawn } from "./levels";
import { periodShort } from "./describe";
import { planContextOf, planJupiter } from "./jupiter/plan";
import { Logo } from "./Logo";
import { Composer } from "./components/Composer";
import { StrategyCard } from "./components/StrategyCard";
import { ScriptCard } from "./components/ScriptCard";
import { KeyDialog } from "./components/KeyDialog";
import { PreviewStage } from "./components/PreviewStage";
import { ProgressSteps } from "./components/ProgressSteps";
import { ResultView } from "./components/ResultView";
import { WhatIfGrid } from "./components/WhatIfGrid";
import { Credit } from "./components/Credit";
import { ConnectAgent } from "./components/ConnectAgent";
import { JupiterDrawer } from "./components/JupiterDrawer";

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

const DEMO_NOTE = "The demo runs the real engine in this browser on CoinGecko candles bundled at build time, for a fixed set of tokens.";

/** On the home page the large mark below says the name, so the header carries only the controls. */
function Header({ kind, brand, hasKey, onKey }: { kind: "demo" | "live"; brand: boolean; hasKey: boolean; onKey: () => void }) {
  return (
    <header className="top">
      {brand && (
        <a className="brand" href="/" onClick={(e) => { e.preventDefault(); location.href = "/"; }}>
          <Logo size={22} />
          <span className="wordmark"><b>Gecko</b>Strategy</span>
        </a>
      )}
      <span className="top-r">
        {kind === "demo" && <span className="badge demo" title={DEMO_NOTE}>Demo data</span>}
        <button type="button" className={hasKey ? "keybtn set" : "keybtn"} onClick={onKey}>
          <KeyRound size={14} aria-hidden="true" />{hasKey ? "Claude key set" : "Add Claude key"}
        </button>
      </span>
    </header>
  );
}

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
  readonly restored: Tested | null;
}

export function App({ source, restored }: Props) {
  const lab = useLab(source, restored);
  const agent = useAgentSettings();
  const [dialog, setDialog] = useState<"settings" | "needed" | null>(null);
  const [drawer, setDrawer] = useState(false);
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

  // A run looks the token up itself, so Enter while the lookup is still going runs once it settles.
  const canPlan = route.kind === "plan" && (pool !== null || candidates.status === "loading");
  const canRun = shown !== null || canPlan || route.kind === "write" || route.kind === "key";
  const status =
    route.kind === "write" ? { text: "Claude writes this as a script", bad: false }
    : route.kind === "key" ? { text: "Add a Claude key to run this", bad: false }
    : null;

  const phase: Phase = lab.run.status === "problem" ? "problem" : lab.run.status === "running" ? "running" : lab.current ? "result" : lab.text.trim() === "" ? "empty" : "typing";

  const write = useCallback(() => {
    if (key === null) { setDialog("needed"); return; }
    void lab.write(lab.text, { key, model: agent.settings.model }, pool);
  }, [key, agent.settings.model, lab, pool]);

  const runNow = useCallback(() => {
    if (shown) { void lab.runScript(shown, pool); return; }
    if (route.kind === "write" || route.kind === "key") { write(); return; }
    if (route.kind === "plan") void lab.runSentence(lab.text, pool);
  }, [shown, route, write, lab, pool]);

  const skipped = !shown && route.kind === "plan" ? route.unread : [];
  const cardHint: ReactNode = skipped.length > 0 ? (
    <p className="skipped">
      Skipped {skipped.map((w) => `"${w}"`).join(", ")}.
      {key !== null && <> <button type="button" className="linkbtn" onClick={write}>Use every word with Claude</button></>}
    </p>
  ) : null;

  const onEditValue = useCallback((path: string, value: string) => {
    const next = setValue(lab.text, parsed, path, value);
    if (phase === "result" && lab.current !== null && lab.text === lab.current.text && pool) void lab.runSentence(next, pool);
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

  const onSaveKey = useCallback((nextKey: string, model: ModelId) => {
    agent.save(nextKey, model);
    const resume = dialog === "needed";
    setDialog(null);
    if (resume) void lab.write(lab.text, { key: nextKey, model }, pool);
  }, [agent, dialog, lab, pool]);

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

  // The orders the shown run's rule becomes on Jupiter, or null when it rests none and the action stays hidden.
  const jupiter = useMemo(() => (lab.current ? planJupiter(lab.current.result.plan, planContextOf(lab.current.result)) : null), [lab.current]);
  const closeDrawer = useCallback(() => setDrawer(false), []);

  const tested = lab.current !== null && lab.current.text === lab.text;
  const empty = phase === "empty";

  return (
    <div className="app" data-phase={phase}>
      <Header kind={source.kind} brand={!empty} hasKey={key !== null} onKey={() => setDialog("settings")} />
      <KeyDialog
        open={dialog !== null}
        reason={dialog ?? "settings"}
        settings={agent.settings}
        onSave={onSaveKey}
        onRemove={() => { agent.remove(); setDialog(null); }}
        onClose={() => setDialog(null)}
      />
      <main className="page">
        {/* One wrapper in every phase, so the composer keeps its focus as the first keystroke leaves the home page. */}
        <div className={empty ? "hero-block" : undefined}>
          {empty && <div className="hero-mark"><Logo size={40} /><span className="wordmark"><b>Gecko</b>Strategy</span></div>}
          <Composer
            value={lab.text}
            parsed={parsed}
            canRun={canRun}
            status={status}
            plain={shown !== null}
            hero={empty}
            placeholder={source.examples[0] ?? "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17"}
            onChange={lab.setText}
            onRun={runNow}
            onWrite={key === null ? null : write}
          />
          {empty && (
            <>
              <div className="chips">
                {[...source.examples.slice(1, 3), ...EXAMPLE_SCRIPTS.filter((ex) => ex.script.template !== undefined).map((ex) => ex.prompt)].map((ex) => (
                  <button key={ex} type="button" className="chip-ex" onClick={() => onExample(ex)}>{ex}</button>
                ))}
              </div>
              <ConnectAgent />
            </>
          )}
        </div>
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
                  program={completion.ok && completion.plan.kind === "script" ? completion.plan.script : null}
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
                  note={unknown && token !== null ? { title: source.kind === "demo" ? `${token} isn't in this demo` : `No Solana pool for ${token}` }
                    : candidates.status === "error" ? { title: `Couldn't look up ${token ?? "the token"}`, body: candidates.error.message } : null}
                />
              )}
              {phase === "running" && lab.run.status === "running" && (
                <ProgressSteps title={lab.run.title} steps={lab.run.steps} />
              )}
              {phase === "problem" && lab.run.status === "problem" && (
                <ProblemStage problem={lab.run.problem} onBack={lab.dismiss} onKey={() => setDialog("settings")} />
              )}
              {phase === "result" && lab.current && (
                <ResultView
                  result={lab.current.result}
                  playKey={lab.current.result.id}
                  whatIf={<WhatIfGrid source={source} result={lab.current.result} sentence={lab.current.text} onPick={(sentence) => void lab.runSentence(sentence, pool)} />}
                  onJupiter={jupiter === null ? null : () => setDrawer(true)}
                />
              )}
            </div>
          </div>
        )}
      </main>
      <footer className="foot"><Credit /><a className="credit" href="https://developers.jup.ag" target="_blank" rel="noreferrer">Powered by Jupiter</a></footer>
      {drawer && jupiter !== null && lab.current && (
        <JupiterDrawer result={lab.current.result} jupiter={jupiter} sourceKind={source.kind} onClose={closeDrawer} />
      )}
    </div>
  );
}
