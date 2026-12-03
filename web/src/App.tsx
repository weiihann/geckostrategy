import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanelLeft, X } from "lucide-react";
import { COHORT_REFUSAL_TEXT, cohortRefusal, planOn, type CohortRow } from "../../src/core/cohort";
import type { RunError, TokenCandidate } from "../../src/core/result";
import type { Defaulted, Script } from "../../src/core/strategy";
import { parseStrategy, setValue } from "../../src/parse";
import { EXAMPLE_SCRIPTS } from "../../src/script/examples";
import { matchSagePrompt, type SageIdea } from "../../src/script/sage";
import type { DataSource } from "./data/source";
import { phaseOf, routeOf, useLab, type Phase, type Tested } from "./useLab";
import { labUrl, readLabUrl, restoreLabUrl } from "./labUrl";
import { addHistoryEntry, deleteHistoryEntry, entryFromResult, readHistory, type HistoryEntry } from "./history";
import { useResource, type Resource } from "./useResource";
import { planContextOf, planJupiter } from "./jupiter/plan";
import { Logo } from "./Logo";
import { Sidebar } from "./components/Sidebar";
import { Composer } from "./components/Composer";
import { StrategyCard } from "./components/StrategyCard";
import { ScriptCard } from "./components/ScriptCard";
import { ProgressSteps } from "./components/ProgressSteps";
import { ResultView } from "./components/ResultView";
import { WhatIfGrid } from "./components/WhatIfGrid";
import { CohortPanel } from "./components/CohortPanel";
import { Credit } from "./components/Credit";
import { ConnectAgent } from "./components/ConnectAgent";
import { JupiterDrawer } from "./components/JupiterDrawer";
import { WalletButton } from "./components/WalletButton";
import { SageDisclosure, SageNoMatch, SageStreamCard, type SageStage } from "./components/SagePanel";

const PLACEHOLDER = "What trading idea should we test?";
const SAGE_PLACEHOLDER = "Describe any strategy in plain language...";
const MISSING_NOTICE = "That run is no longer available and was removed from history.";
const DEMO_NOTE = "The demo runs the real engine in this browser on CoinGecko candles bundled at build time, for a fixed set of tokens.";
const SEARCH_DEBOUNCE_MS = 400;
const SIDEBAR_KEY = "gs.sidebar";

function readSidebarPref(): boolean {
  if (typeof window === "undefined") return true;
  if (window.matchMedia("(max-width: 900px)").matches) return false;
  try {
    const saved = window.localStorage.getItem(SIDEBAR_KEY);
    if (saved === "closed") return false;
    if (saved === "open") return true;
  } catch {}
  return true;
}

function writeSidebarPref(open: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_KEY, open ? "open" : "closed");
  } catch {}
}

const ERROR_COPY: Record<RunError["code"], (e: RunError) => string> = {
  token_not_found: (e) => e.message,
  no_data: (e) => e.message,
  pool_mismatch: () => "That pool doesn't trade the token. Pick another pool on the card.",
  invalid_strategy: (e) => e.message,
  upstream: () => "CoinGecko didn't answer. Try again in a moment.",
  rate_limited: (e) => e.message,
  script_error: (e) => e.message,
};

function Header({
  kind,
  home,
  sageMode,
  sidebarOpen,
  onToggleSidebar,
  onNew,
}: {
  kind: "demo" | "live";
  home: boolean;
  sageMode: boolean;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onNew: () => void;
}) {
  return (
    <header className="top">
      <button
        type="button"
        className="sb-toggle"
        aria-label={sidebarOpen ? "Collapse sidebar" : "Open past runs"}
        aria-expanded={sidebarOpen}
        onClick={onToggleSidebar}
      >
        <PanelLeft size={18} aria-hidden="true" />
      </button>
      {!home && (
        <a
          className="brand top-brand"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            onNew();
          }}
        >
          <Logo size={20} />
          <span className="wordmark"><b>Gecko</b>Strategy</span>
        </a>
      )}
      <span className="top-r">
        <WalletButton />
        {sageMode && <span className="sage-demo-tag" title="Sage replays programs prepared in advance. Connect your AI agent to write any idea.">Demo · Sage</span>}
        {kind === "demo" && <span className="badge demo" title={DEMO_NOTE}>Demo data</span>}
      </span>
    </header>
  );
}

function ProblemStage({ error, onBack }: { error: RunError; onBack: () => void }) {
  const title = error.code === "script_error" ? "The script failed" : "Couldn't run this";
  return (
    <section className="stage error" role="alert">
      <div className="stage-body">
        <div className="stage-message">
          <b>{title}</b>
          <span>{ERROR_COPY[error.code](error)}</span>
          <button type="button" className="btn" onClick={onBack}>Back to the idea</button>
        </div>
      </div>
    </section>
  );
}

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
  readonly missingRunId?: string | null;
}

export function App({ source, restored, missingRunId = null }: Props) {
  const [entries, setEntries] = useState<readonly HistoryEntry[]>(() => readHistory(source.kind));
  const [notice, setNotice] = useState<string | null>(missingRunId ? MISSING_NOTICE : null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(readSidebarPref);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  /** The run whose cohort tab is open, so the tab belongs to its result and closes when another run shows. */
  const [cohortFor, setCohortFor] = useState<string | null>(null);
  const [sageMode, setSageMode] = useState(false);
  const [sageStage, setSageStage] = useState<SageStage>({ kind: "idle" });
  const [sageWash, setSageWash] = useState<{ active: boolean; x: number; y: number; entering: boolean }>({
    active: false,
    x: 720,
    y: 450,
    entering: true,
  });
  const sageTimers = useRef<number[]>([]);
  const washRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = washRef.current;
    if (!el) return;
    el.style.setProperty("--sage-x", `${sageWash.x}px`);
    el.style.setProperty("--sage-y", `${sageWash.y}px`);
  }, [sageWash.x, sageWash.y]);
  const openToken = useRef(0);
  const exampleIndex = useRef(0);

  useEffect(() => {
    if (!missingRunId) return;
    setEntries(deleteHistoryEntry(source.kind, missingRunId));
  }, [missingRunId, source.kind]);

  const onComplete = useCallback(
    (tested: Tested) => {
      setNotice(null);
      setOpeningId(null);
      setEntries(addHistoryEntry(source.kind, entryFromResult(tested.text, tested.result)));
      const url = labUrl(tested.result.id, tested.text);
      if (`${location.pathname}${location.search}` !== url) history.pushState(null, "", url);
    },
    [source.kind],
  );

  const lab = useLab(source, restored, onComplete);
  const { parsed, completion } = lab;
  const shown = lab.script;
  const phase: Phase = phaseOf(lab);
  const home = phase === "home";
  const token = shown ? shown.script.token : parsed.draft.token;
  const route = useMemo(() => routeOf(lab.text, parsed, completion), [lab.text, parsed, completion]);

  // Typing on home does not show a strategy card or chart, so token lookup waits until a run is shown.
  const lookupToken = home ? null : token;
  const searchFor = useDebounced(lookupToken, SEARCH_DEBOUNCE_MS);
  const found = useResource(
    (): Promise<readonly TokenCandidate[]> => (searchFor === null ? Promise.resolve([]) : source.searchTokens(searchFor)),
    [searchFor, source],
  );
  const candidates: Resource<readonly TokenCandidate[]> = searchFor === lookupToken ? found : { status: "loading", retry: found.retry };
  useEffect(() => {
    if (home || candidates.status !== "ready") return;
    if (!candidates.data.some((k) => k.pool.address === lab.pool)) lab.setPool(candidates.data[0]?.pool.address ?? null);
  }, [home, candidates, lab]);
  const clearSageTimers = useCallback(() => {
    for (const id of sageTimers.current) window.clearTimeout(id);
    sageTimers.current = [];
  }, []);

  const startSageIdea = useCallback(
    (idea: SageIdea, prompt: string) => {
      clearSageTimers();
      openToken.current += 1;
      setOpeningId(null);
      setNotice(null);
      lab.setText(prompt);
      const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reduced) {
        setSageStage({ kind: "idle" });
        void lab.runScript({ text: prompt, script: idea.script, defaulted: [] }, null);
        return;
      }
      setSageStage({ kind: "thinking", idea, prompt });
      const total = idea.script.source.length;
      const t1 = window.setTimeout(() => {
        let shownChars = 0;
        const step = Math.max(12, Math.ceil(total / 24));
        const tick = () => {
          shownChars = Math.min(total, shownChars + step);
          setSageStage({ kind: "writing", idea, prompt, shownChars });
          if (shownChars < total) {
            sageTimers.current.push(window.setTimeout(tick, 38));
          } else {
            sageTimers.current.push(
              window.setTimeout(() => {
                setSageStage({ kind: "idle" });
                void lab.runScript({ text: prompt, script: idea.script, defaulted: [] }, null);
              }, 220),
            );
          }
        };
        tick();
      }, 520);
      sageTimers.current.push(t1);
    },
    [clearSageTimers, lab],
  );

  const onToggleSage = useCallback(
    (origin: { x: number; y: number }) => {
      clearSageTimers();
      setSageStage({ kind: "idle" });
      const entering = !sageMode;
      const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reduced) {
        setSageMode(entering);
        return;
      }
      setSageWash({ active: true, x: origin.x, y: origin.y, entering });
      sageTimers.current.push(
        window.setTimeout(() => {
          setSageMode(entering);
        }, 220),
      );
      sageTimers.current.push(
        window.setTimeout(() => {
          setSageWash((w) => ({ ...w, active: false }));
        }, 660),
      );
    },
    [clearSageTimers, sageMode],
  );

  useEffect(() => clearSageTimers, [clearSageTimers]);

  const pool = lab.pool;
  const canPlan = route.kind === "plan" && (home || pool !== null || candidates.status === "loading");
  const sageBusy = sageStage.kind === "thinking" || sageStage.kind === "writing";
  const canRun = sageMode ? lab.text.trim() !== "" && !sageBusy : shown !== null || canPlan;
  const askAgent =
    !sageMode && shown === null && lab.text.trim() !== "" && route.kind === "wait" && (parsed.refusals.length > 0 || parsed.unread.length > 0);

  const runNow = useCallback(() => {
    if (sageMode) {
      const prompt = lab.text.trim();
      if (!prompt) return;
      const matched = matchSagePrompt(prompt);
      if (!matched) {
        clearSageTimers();
        setSageStage({ kind: "nomatch", prompt });
        return;
      }
      startSageIdea(matched, prompt);
      return;
    }
    openToken.current += 1;
    setOpeningId(null);
    setNotice(null);
    if (shown) {
      void lab.runScript(shown, pool);
      return;
    }
    if (route.kind === "plan") void lab.runSentence(lab.text, home ? null : pool);
  }, [sageMode, clearSageTimers, startSageIdea, shown, route, lab, pool, home]);

  const examples = useMemo(
    () => [
      ...source.examples,
      ...EXAMPLE_SCRIPTS.filter((ex) => ex.script.template !== undefined).map((ex) => ex.prompt),
    ],
    [source.examples],
  );

  const onSeeExample = useCallback(() => {
    if (examples.length === 0) return;
    const next = examples[exampleIndex.current % examples.length]!;
    exampleIndex.current += 1;
    openToken.current += 1;
    setOpeningId(null);
    setNotice(null);
    void lab.runSentence(next, null);
  }, [examples, lab]);

  const reopenFromSearch = useCallback(
    async (search: string, mode: "push" | "pop") => {
      const link = readLabUrl(search);
      if (!link) {
        openToken.current += 1;
        setOpeningId(null);
        setDrawer(false);
        lab.reset();
        return;
      }
      const tokenId = ++openToken.current;
      setOpeningId(link.runId);
      setNotice(null);
      const outcome = await restoreLabUrl(source, search);
      if (tokenId !== openToken.current) return;
      setOpeningId(null);
      if (outcome.kind === "found") {
        setDrawer(false);
        lab.open({ text: outcome.sentence, result: outcome.result });
        if (mode === "push") {
          const url = labUrl(outcome.runId, outcome.sentence);
          if (`${location.pathname}${location.search}` !== url) history.pushState(null, "", url);
        }
        return;
      }
      if (outcome.kind === "missing") {
        setEntries(deleteHistoryEntry(source.kind, outcome.runId));
        setNotice(MISSING_NOTICE);
        if (mode === "pop") {
          history.replaceState(null, "", "/");
          lab.reset();
        }
      }
    },
    [source, lab],
  );

  useEffect(() => {
    const onPopState = () => {
      if (window.matchMedia("(max-width: 900px)").matches) setSidebarOpen(false);
      void reopenFromSearch(location.search, "pop");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [reopenFromSearch]);

  const onNewStrategy = useCallback(() => {
    openToken.current += 1;
    setOpeningId(null);
    if (window.matchMedia("(max-width: 900px)").matches) setSidebarOpen(false);
    setDrawer(false);
    setNotice(null);
    lab.reset();
    if (`${location.pathname}${location.search}` !== "/") history.pushState(null, "", "/");
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("textarea.input")?.focus());
  }, [lab]);

  const onSelectEntry = useCallback(
    (entry: HistoryEntry) => {
      if (window.matchMedia("(max-width: 900px)").matches) setSidebarOpen(false);
      const url = labUrl(entry.runId, entry.say);
      if (lab.current?.result.id === entry.runId && lab.run.status === "idle") {
        if (`${location.pathname}${location.search}` !== url) history.pushState(null, "", url);
        return;
      }
      const q = url.indexOf("?");
      void reopenFromSearch(q >= 0 ? url.slice(q) : "", "push");
    },
    [lab.current, lab.run.status, reopenFromSearch],
  );

  const onDeleteEntry = useCallback(
    (runId: string) => {
      setEntries(deleteHistoryEntry(source.kind, runId));
      if (lab.current?.result.id === runId) {
        openToken.current += 1;
        setOpeningId(null);
        setDrawer(false);
        lab.reset();
        if (`${location.pathname}${location.search}` !== "/") history.replaceState(null, "", "/");
      }
    },
    [source.kind, lab],
  );

  const skipped = !shown && route.kind === "plan" ? route.unread : [];
  const cardHint: ReactNode = skipped.length > 0 ? (
    <p className="skipped">Skipped {skipped.map((w) => `"${w}"`).join(", ")}.</p>
  ) : null;

  const onEditValue = useCallback(
    (path: string, value: string) => {
      const next = setValue(lab.text, parsed, path, value);
      if (phase === "result" && lab.current !== null && lab.text === lab.current.text && pool) void lab.runSentence(next, pool);
      else lab.setText(next);
    },
    [lab, parsed, phase, pool],
  );

  const onScriptChange = useCallback(
    (script: Script, cleared: Defaulted | null) => {
      if (!shown) return;
      void lab.runScript({ text: shown.text, script, defaulted: shown.defaulted.filter((d) => d !== cleared) }, pool);
    },
    [lab, shown, pool],
  );

  const onScriptPool = useCallback(
    (address: string) => {
      lab.setPool(address);
      if (shown) void lab.runScript(shown, address);
    },
    [lab, shown],
  );

  const prevPhase = useRef<Phase>(phase);
  useEffect(() => {
    if (phase === "result" && prevPhase.current === "running") window.scrollTo({ top: 0, behavior: "smooth" });
    prevPhase.current = phase;
  }, [phase]);

  const jupiter = useMemo(() => (lab.current ? planJupiter(lab.current.result.plan, planContextOf(lab.current.result)) : null), [lab.current]);
  const refusal = lab.current === null ? null : cohortRefusal(lab.current.result.plan);
  const cohortOpen = lab.current !== null && cohortFor === lab.current.result.id;
  const openCohort = useCallback(() => setCohortFor(lab.current?.result.id ?? null), [lab.current]);
  const openRow = useCallback(
    (row: CohortRow) => {
      const current = lab.current;
      if (current === null) return;
      const text = setValue(current.text, parseStrategy(current.text, { now: lab.now }), "/token", row.token.symbol);
      void lab.runOn(text, planOn(current.result.plan, row.token.symbol), current.result.defaulted, row.pool.address);
    },
    [lab],
  );
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const setSidebar = useCallback((next: boolean | ((v: boolean) => boolean)) => {
    setSidebarOpen((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      if (typeof window !== "undefined" && !window.matchMedia("(max-width: 900px)").matches) {
        writeSidebarPref(resolved);
      }
      return resolved;
    });
  }, []);
  const closeSidebar = useCallback(() => setSidebar(false), [setSidebar]);
  const toggleSidebar = useCallback(() => setSidebar((v) => !v), [setSidebar]);

  const tested = lab.current !== null && lab.current.text === lab.text;
  const activeId = lab.current?.result.id ?? null;

  return (
    <div
      className="shell"
      data-phase={phase}
      data-sidebar={sidebarOpen ? "open" : "closed"}
      data-sage={sageMode ? "on" : "off"}
    >
      <div
        ref={washRef}
        className={sageWash.active ? "sage-wash active" : "sage-wash"}
        data-entering={sageWash.entering ? "true" : "false"}
        aria-hidden="true"
      />
      <Sidebar
        entries={entries}
        activeId={activeId}
        openingId={openingId}
        open={sidebarOpen}
        onClose={closeSidebar}
        onNew={onNewStrategy}
        onSelect={onSelectEntry}
        onDelete={onDeleteEntry}
      />
      <div className="app" data-phase={phase}>
        <Header
          kind={source.kind}
          home={home}
          sageMode={sageMode}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={toggleSidebar}
          onNew={onNewStrategy}
        />
        <main className="page">
          {notice && (
            <div className="notice" role="status">
              <span>{notice}</span>
              <button type="button" className="notice-x" aria-label="Dismiss" onClick={() => setNotice(null)}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}
          {/* One wrapper in every phase, so the composer keeps its focus across state transitions. */}
          <div className={home ? "hero-block" : undefined}>
            {home && (
              <div className="hero-mark">
                <Logo size={38} />
                <span className="wordmark"><b>Gecko</b>Strategy</span>
              </div>
            )}
            <Composer
              value={lab.text}
              parsed={parsed}
              canRun={canRun}
              askAgent={askAgent}
              plain={shown !== null}
              sageMode={sageMode}
              onToggleSage={onToggleSage}
              hero={home}
              placeholder={sageMode ? SAGE_PLACEHOLDER : PLACEHOLDER}
              onChange={(next) => {
                if (sageStage.kind === "nomatch") setSageStage({ kind: "idle" });
                lab.setText(next);
              }}
              onRun={runNow}
            />
            {sageMode && (sageStage.kind === "thinking" || sageStage.kind === "writing") && (
              <SageStreamCard stage={sageStage} />
            )}
            {sageMode && sageStage.kind === "nomatch" && (
              <SageNoMatch onPick={(idea) => startSageIdea(idea, idea.prompt)} />
            )}
            {sageMode && home && sageStage.kind === "idle" && (
              <SageDisclosure onPick={(idea) => startSageIdea(idea, idea.prompt)} />
            )}
            {!sageMode && home && (
              <div className="home-links">
                <button type="button" className="home-link" onClick={onSeeExample}>
                  See an example
                </button>
                <ConnectAgent />
              </div>
            )}
          </div>
          {!home && (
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
              <div className="right">
                {phase === "running" && lab.run.status === "running" && (
                  <ProgressSteps title={lab.run.title} steps={lab.run.steps} />
                )}
                {phase === "problem" && lab.run.status === "problem" && (
                  <ProblemStage error={lab.run.error} onBack={lab.dismiss} />
                )}
                {phase === "result" && lab.current && (
                  <ResultView
                    result={lab.current.result}
                    playKey={lab.current.result.id}
                    whatIf={
                      <>
                        {cohortOpen ? null : (
                          <WhatIfGrid
                            source={source}
                            result={lab.current.result}
                            sentence={lab.current.text}
                            onPick={(sentence) => void lab.runSentence(sentence, pool)}
                          />
                        )}
                        <CohortPanel
                          key={lab.current.result.id}
                          source={source}
                          result={lab.current.result}
                          open={cohortOpen}
                          onGrid={() => setCohortFor(null)}
                          onOpenRow={openRow}
                        />
                      </>
                    }
                    onCohort={refusal === null ? openCohort : null}
                    cohortNote={refusal === null ? null : COHORT_REFUSAL_TEXT[refusal]}
                    cohortOpen={cohortOpen}
                    onJupiter={jupiter === null ? null : () => setDrawer(true)}
                  />
                )}
              </div>
            </div>
          )}
        </main>
        <footer className="foot">
          <Credit />
          <a className="credit" href="https://developers.jup.ag" target="_blank" rel="noreferrer">Powered by Jupiter</a>
        </footer>
        {drawer && jupiter !== null && lab.current && (
          <JupiterDrawer result={lab.current.result} jupiter={jupiter} sourceKind={source.kind} onClose={closeDrawer} />
        )}
      </div>
    </div>
  );
}
