import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Code2, PanelLeft, Wallet, X } from "lucide-react";
import { COHORT_REFUSAL_TEXT, cohortRefusal, planOn, type CohortRow } from "../../src/core/cohort";
import type { RunError, RunResult, TokenCandidate } from "../../src/core/result";
import { copyLink, readCopyLink, type CopyAsk, type Defaulted, type Script } from "../../src/core/strategy";
import { parseCopy, parseStrategy, setValue } from "../../src/parse";
import { matchSagePrompt, type SageIdea } from "../../src/script/sage";
import type { DataSource } from "./data/source";
import { phaseOf, routeOf, useLab, type Phase, type Tested } from "./useLab";
import { fallbackSentenceOf, labUrl, readLabUrl, restoreLabUrl } from "./labUrl";
import { addHistoryEntry, deleteHistoryEntry, entryFromResult, readHistory, type HistoryEntry } from "./history";
import { useResource, type Resource } from "./useResource";
import { useDebounced } from "./useDebounced";
import { draftFor, ownDraft, readDrafts, saveDraft, scriptOf, type EditorDraft } from "./editor/draft";
import { problemOf } from "./editor/problem";
import type { ScriptPlace } from "../../src/script/error";
import { planContextOf, planJupiter } from "./jupiter/plan";
import { Logo } from "./Logo";
import { Sidebar } from "./components/Sidebar";
import { Composer } from "./components/Composer";
import { StrategyCard } from "./components/StrategyCard";
import { ScriptCard } from "./components/ScriptCard";
import { ProgressSteps } from "./components/ProgressSteps";
import { ResultSkeleton, ResultView, StrategyCardSkeleton, type ReplayOrigin } from "./components/ResultView";
import { WhatIfGrid } from "./components/WhatIfGrid";
import { CohortPanel } from "./components/CohortPanel";
import { MonteCarloPanel } from "./components/MonteCarloPanel";
import { Credit } from "./components/Credit";
import { ConnectAgent } from "./components/ConnectAgent";
import { JupiterDrawer } from "./components/JupiterDrawer";
import { WalletButton } from "./components/WalletButton";
import { EditorPane } from "./components/EditorPane";
import { SageDisclosure, SageNoMatch, SageStreamCard, type SageStage } from "./components/SagePanel";
import { CopyCard, CopyForm } from "./components/Copy";

const PLACEHOLDER = "What trading idea should we test?";
const SAGE_PLACEHOLDER = "Describe any strategy in plain language...";
const MISSING_NOTICE = "That run is no longer available and was removed from history.";
const DEMO_NOTE = "The demo runs the real engine in this browser on CoinGecko candles bundled at build time, for a fixed set of tokens.";
const SEARCH_DEBOUNCE_MS = 400;
const SIDEBAR_KEY = "gs.sidebar";
const RSI_EXAMPLE = "Buy WIF when hourly RSI drops under 30, sell above 50.";
const DCA_EXAMPLE = "DCA $50 into JUP every day for the last 3 months.";

interface LandingChip {
  readonly kind: string;
  readonly sentence: string;
}

function readSidebarPref(hasHistory: boolean): boolean {
  if (typeof window === "undefined") return hasHistory;
  if (window.matchMedia("(max-width: 900px)").matches) return false;
  try {
    const saved = window.localStorage.getItem(SIDEBAR_KEY);
    if (saved === "closed") return false;
    if (saved === "open") return true;
  } catch {}
  return hasHistory;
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
        <WalletButton quiet={home} />
        {sageMode && <span className="sage-demo-tag" title="Sage replays programs prepared in advance. Connect your AI agent to write any idea.">Demo · Sage</span>}
        {kind === "demo" && <span className="badge demo" title={DEMO_NOTE}>Demo data</span>}
      </span>
    </header>
  );
}

function ProblemStage({ error, onRetry, onBack }: { error: RunError; onRetry: () => void; onBack: () => void }) {
  const title = error.code === "script_error" ? "The script failed" : "Couldn't run this";
  return (
    <section className="stage error" role="alert">
      <div className="stage-body">
        <div className="stage-message">
          <b>{title}</b>
          <span>{ERROR_COPY[error.code](error)}</span>
          <div className="stage-actions">
            <button type="button" className="btn primary" onClick={onRetry}>Retry</button>
            <button type="button" className="btn" onClick={onBack}>Back to the idea</button>
          </div>
        </div>
      </div>
    </section>
  );
}

/** What the page shows: the lab, the code editor on a draft, or the copy form. `problem` is the failure the draft's last run came back with. */
type Front = { readonly kind: "lab" } | { readonly kind: "editor"; readonly draft: EditorDraft; readonly problem: ScriptPlace | null } | { readonly kind: "copy"; readonly wallet: string | null };

interface Props {
  readonly source: DataSource;
  readonly restored: Tested | null;
  readonly missingRunId?: string | null;
  readonly initialSearch?: string;
}

export function App({ source, restored, missingRunId = null, initialSearch = "" }: Props) {
  const initialLink = useMemo(() => (restored === null && initialSearch !== "" ? readLabUrl(initialSearch) : null), [restored, initialSearch]);
  const initialCopy = useMemo(() => (restored === null && initialSearch !== "" ? readCopyLink(initialSearch) : null), [restored, initialSearch]);
  /** The copy in flight, which the left card shows until its result arrives. */
  const [copying, setCopying] = useState<CopyAsk | null>(initialCopy);
  const [entries, setEntries] = useState<readonly HistoryEntry[]>(() => readHistory(source.kind));
  const [notice, setNotice] = useState<string | null>(missingRunId ? MISSING_NOTICE : null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => readSidebarPref(entries.length > 0));
  const [openingId, setOpeningId] = useState<string | null>(() => initialLink?.runId ?? null);
  const [restoring, setRestoring] = useState<boolean>(() => initialLink !== null);
  const [replayState, setReplayState] = useState<{ readonly origin: ReplayOrigin; readonly seq: number }>({ origin: "reopened", seq: 0 });
  const [drawer, setDrawer] = useState(false);
  const [front, setFront] = useState<Front>({ kind: "lab" });
  const [referenceOpen, setReferenceOpen] = useState(false);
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

  useEffect(() => {
    if (!missingRunId) return;
    setEntries(deleteHistoryEntry(source.kind, missingRunId));
  }, [missingRunId, source.kind]);

  const onComplete = useCallback(
    (tested: Tested) => {
      setNotice(null);
      setOpeningId(null);
      setRestoring(false);
      setReplayState((s) => ({ origin: "fresh", seq: s.seq + 1 }));
      // A copy has no sentence: its history line names the wallet and its link carries the wallet and window.
      setEntries(addHistoryEntry(source.kind, entryFromResult(tested.text || fallbackSentenceOf(tested.result), tested.result)));
      const url = tested.result.plan.kind === "copy" ? copyLink(tested.result.plan.copy) : labUrl(tested.result.id, tested.text);
      if (`${location.pathname}${location.search}` !== url) history.pushState(null, "", url);
    },
    [source.kind],
  );

  const lab = useLab(source, restored, onComplete);
  const { parsed, completion } = lab;
  const shown = lab.script;
  const phase: Phase = phaseOf(lab);
  const home = phase === "home" && !restoring && front.kind === "lab";
  const token = shown ? shown.script.token : parsed.draft.token;
  const route = useMemo(() => routeOf(lab.text, parsed, completion), [lab.text, parsed, completion]);

  // Typing on home does not show a strategy card or chart, so token lookup waits until a run is shown.
  const lookupToken = home || front.kind === "editor" ? null : token;
  const searchFor = useDebounced(lookupToken, SEARCH_DEBOUNCE_MS);
  const found = useResource(
    (): Promise<readonly TokenCandidate[]> => (searchFor === null ? Promise.resolve([]) : source.searchTokens(searchFor)),
    [searchFor, source],
  );
  const candidates: Resource<readonly TokenCandidate[]> = searchFor === lookupToken ? found : { status: "loading", retry: found.retry };
  useEffect(() => {
    if (home || front.kind === "editor" || candidates.status !== "ready") return;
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
  /** The wallet a "Copy <address>" idea names, or null for any other idea. */
  const copyWallet = useMemo(() => (sageMode ? null : parseCopy(lab.text)), [sageMode, lab.text]);
  const canRun = sageMode ? lab.text.trim() !== "" && !sageBusy : copyWallet !== null || shown !== null || canPlan;
  const askAgent =
    !sageMode && copyWallet === null && shown === null && lab.text.trim() !== "" && route.kind === "wait" && (parsed.refusals.length > 0 || parsed.unread.length > 0);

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
    if (copyWallet !== null) {
      setFront({ kind: "copy", wallet: copyWallet });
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
  }, [sageMode, clearSageTimers, startSageIdea, copyWallet, shown, route, lab, pool, home]);

  const landingChips = useMemo<readonly LandingChip[]>(
    () => [
      { kind: "RSI rule", sentence: RSI_EXAMPLE },
      { kind: "Price level", sentence: source.examples[0] ?? "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10." },
      { kind: "DCA rule", sentence: DCA_EXAMPLE },
    ],
    [source.examples],
  );

  const onPickChip = useCallback(
    (sentence: string) => {
      openToken.current += 1;
      setOpeningId(null);
      setNotice(null);
      void lab.runSentence(sentence, null);
    },
    [lab],
  );

  const startCopy = useCallback(
    (ask: CopyAsk) => {
      openToken.current += 1;
      setOpeningId(null);
      setNotice(null);
      setDrawer(false);
      setFront({ kind: "lab" });
      setCopying(ask);
      void lab.runCopy(ask);
    },
    [lab],
  );

  const reopenFromSearch = useCallback(
    async (search: string, mode: "push" | "pop") => {
      const copy = readCopyLink(search);
      if (copy !== null) {
        setRestoring(false);
        startCopy(copy);
        return;
      }
      const link = readLabUrl(search);
      setFront({ kind: "lab" });
      if (!link) {
        openToken.current += 1;
        setOpeningId(null);
        setRestoring(false);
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
      setRestoring(false);
      if (outcome.kind === "found") {
        setDrawer(false);
        setReplayState((s) => ({ origin: "reopened", seq: s.seq + 1 }));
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
    [source, lab, startCopy],
  );

  const initialStarted = useRef(false);
  useEffect(() => {
    if (initialStarted.current) return;
    if (initialCopy !== null) {
      initialStarted.current = true;
      startCopy(initialCopy);
      return;
    }
    if (initialLink === null) return;
    initialStarted.current = true;
    if (initialLink.sentence !== "") lab.setText(initialLink.sentence);
    void reopenFromSearch(initialSearch, "pop");
  }, [initialCopy, initialLink, initialSearch, lab, reopenFromSearch, startCopy]);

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
    setFront({ kind: "lab" });
    setOpeningId(null);
    setRestoring(false);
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

  /** Opens the editor on a draft, saved at once so a trip back or a reload finds it. */
  const openEditor = useCallback(
    (draft: EditorDraft) => {
      saveDraft(source.kind, draft);
      setFront({ kind: "editor", draft, problem: null });
    },
    [source.kind],
  );

  const writeCode = useCallback(() => openEditor(ownDraft(readDrafts(source.kind))), [openEditor, source.kind]);

  const editCode = useCallback(
    (run: RunResult) => {
      if (run.plan.kind !== "script") return;
      openEditor(draftFor(readDrafts(source.kind), { id: run.id, pool: run.token.pool.address, ...(run.arrivedVia === undefined ? {} : { arrivedVia: run.arrivedVia }) }, run.plan.script));
    },
    [openEditor, source.kind],
  );

  const onDraftChange = useCallback(
    (draft: EditorDraft) => {
      const next = { ...draft, at: Date.now() };
      saveDraft(source.kind, next);
      setFront((current) => (current.kind === "editor" ? { ...current, draft: next } : current));
    },
    [source.kind],
  );

  /** Runs the open draft. A result goes to the lab. A failure comes back to the editor, at its line when it names one. */
  const runEditor = useCallback(async () => {
    if (front.kind !== "editor" || lab.run.status === "running") return;
    const { draft } = front;
    const built = scriptOf(draft);
    if (!built.ok) {
      setFront({ kind: "editor", draft, problem: { line: null, column: null, bar: null, text: built.problem } });
      return;
    }
    const outcome = await lab.runScript({ text: built.script.summary.join(" "), script: built.script, defaulted: [] }, draft.pool);
    if (outcome === null) return;
    if (outcome.ok) {
      saveDraft(source.kind, { ...draft, produced: outcome.result.id });
      setFront({ kind: "lab" });
      return;
    }
    lab.dismiss();
    setFront({ kind: "editor", draft, problem: problemOf(outcome.error) });
  }, [front, lab, source.kind]);

  const skipped = !shown && route.kind === "plan" ? route.unread : [];
  const program = completion.ok && completion.plan.kind === "script" ? completion.plan.script : null;
  /** The script run on screen, outside Sage mode, when its program can go back to the editor. */
  const shownResult = !sageMode && phase === "result" && lab.current !== null ? lab.current.result : null;
  const editable = shownResult !== null && shownResult.plan.kind === "script" ? { run: shownResult, script: shownResult.plan.script } : null;
  /** What the run on screen recorded about where its program came from. While a re-run is in flight, the run before it still stands. */
  const arrivedVia =
    lab.current !== null && shown !== null && lab.current.result.plan.kind === "script" && lab.current.result.plan.script.source === shown.script.source
      ? lab.current.result.arrivedVia
      : undefined;
  const cardHint: ReactNode = skipped.length > 0 ? (
    <p className="skipped">Skipped {skipped.map((w) => `"${w}"`).join(", ")}.</p>
  ) : null;
  /** The copy the left card shows: the one in flight, or the finished one while the composer is still empty under it. */
  const copyShown: { readonly ask: CopyAsk; readonly result: RunResult | null } | null =
    phase === "result"
      ? lab.current !== null && lab.current.result.plan.kind === "copy" && lab.text === lab.current.text
        ? { ask: lab.current.result.plan.copy, result: lab.current.result }
        : null
      : lab.text === "" && copying !== null && phase !== "home"
        ? { ask: copying, result: null }
        : null;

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


  const jupiter = useMemo(() => (lab.current ? planJupiter(lab.current.result.plan, planContextOf(lab.current.result)) : null), [lab.current]);
  const refusal = lab.current === null ? null : cohortRefusal(lab.current.result.plan);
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
      <div className="app" data-phase={phase} data-front={front.kind}>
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
          {front.kind === "lab" && (
          <div className={home ? "hero-block" : undefined}>
            {home && (
              <div className="hero-head">
                <div className="hero-mark">
                  <Logo size={38} />
                  <span className="wordmark"><b>Gecko</b>Strategy</span>
                </div>
                <p className="hero-tagline">Test a Solana trading idea on real prices, after fees and slippage.</p>
              </div>
            )}
            <Composer
              value={lab.text}
              parsed={parsed}
              canRun={canRun}
              askAgent={askAgent}
              plain={shown !== null}
              settled={phase === "result" && tested}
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
            {home && (
              <div className="hero-slot">
                <div className="hero-slot-group" data-off={sageMode ? "true" : undefined} inert={sageMode ? true : undefined}>
                  <div className="home-links">
                    <div className="home-chips" role="group" aria-label="Example rules">
                      {landingChips.map((chip) => (
                        <button key={chip.kind} type="button" className="home-chip" onClick={() => onPickChip(chip.sentence)}>
                          <span className="home-chip-kind">{chip.kind}</span>
                          <span className="home-chip-text">{chip.sentence.replace(/\.$/, "")}</span>
                        </button>
                      ))}
                    </div>
                    <div className="home-actions">
                      <button type="button" className="home-link" onClick={writeCode} onPointerEnter={() => void import("./editor/lazy")}>
                        <Code2 size={14} aria-hidden="true" />Write code
                      </button>
                      <button type="button" className="home-link" onClick={() => setFront({ kind: "copy", wallet: null })}>
                        <Wallet size={14} aria-hidden="true" />Copy a wallet
                      </button>
                      <ConnectAgent />
                    </div>
                  </div>
                </div>
                <div className="hero-slot-group" data-off={sageMode && sageStage.kind === "idle" ? undefined : "true"} inert={sageMode && sageStage.kind === "idle" ? undefined : true}>
                  <SageDisclosure onPick={(idea) => startSageIdea(idea, idea.prompt)} />
                </div>
                <div className="hero-slot-group" data-off={sageMode && sageStage.kind !== "idle" ? undefined : "true"} inert={sageMode && sageStage.kind !== "idle" ? undefined : true}>
                  {(sageStage.kind === "thinking" || sageStage.kind === "writing") && <SageStreamCard stage={sageStage} />}
                  {sageStage.kind === "nomatch" && <SageNoMatch onPick={(idea) => startSageIdea(idea, idea.prompt)} />}
                </div>
              </div>
            )}
            {!home && sageMode && (sageStage.kind === "thinking" || sageStage.kind === "writing") && <SageStreamCard stage={sageStage} />}
            {!home && sageMode && sageStage.kind === "nomatch" && <SageNoMatch onPick={(idea) => startSageIdea(idea, idea.prompt)} />}
          </div>
          )}
          {front.kind === "lab" && !home && (
            <div className="lab">
              <div className="left">
                {restoring && lab.current === null ? (
                  <StrategyCardSkeleton />
                ) : copyShown !== null ? (
                  <CopyCard ask={copyShown.ask} result={copyShown.result} compact={phase === "result"} />
                ) : shown ? (
                  <ScriptCard
                    shown={shown}
                    arrivedVia={arrivedVia}
                    candidates={candidates}
                    pool={pool}
                    priced={shownResult?.token.pool ?? null}
                    pickerOpen={lab.pickerOpen}
                    examples={source.examples}
                    kind={source.kind}
                    compact={phase === "result"}
                    tested={tested && lab.current?.result.plan.kind === "script"}
                    now={lab.now}
                    onPool={onScriptPool}
                    onPicker={lab.setPickerOpen}
                    onChange={onScriptChange}
                    onEdit={editable === null ? null : () => editCode(editable.run)}
                  />
                ) : (
                  <StrategyCard
                    parsed={parsed}
                    candidates={candidates}
                    pool={pool}
                    priced={shownResult?.token.pool ?? null}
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
                    program={program}
                    onEdit={editable !== null && program !== null && editable.script.source === program.source ? () => editCode(editable.run) : null}
                  />
                )}
              </div>
              <div className="right">
                {restoring && lab.current === null && (
                  <ResultSkeleton />
                )}
                {phase === "running" && lab.run.status === "running" && (
                  <ProgressSteps title={lab.run.title} steps={lab.run.steps} onCancel={lab.cancel} />
                )}
                {phase === "problem" && lab.run.status === "problem" && (
                  <ProblemStage error={lab.run.error} onRetry={lab.retry} onBack={lab.dismiss} />
                )}
                {phase === "result" && lab.current && (
                  <ResultView
                    result={lab.current.result}
                    sentence={lab.current.text}
                    playKey={`${lab.current.result.id}:${replayState.seq}`}
                    origin={replayState.origin}
                    whatIf={
                      <WhatIfGrid
                        source={source}
                        result={lab.current.result}
                        sentence={lab.current.text}
                        onPick={(sentence) => void lab.runSentence(sentence, pool)}
                      />
                    }
                    renderCohort={(open) => (
                      <CohortPanel
                        key={lab.current!.result.id}
                        source={source}
                        result={lab.current!.result}
                        open={open}
                        onOpenRow={openRow}
                      />
                    )}
                    renderMonteCarlo={(open) => (
                      <MonteCarloPanel
                        key={lab.current!.result.id}
                        result={lab.current!.result}
                        open={open}
                      />
                    )}
                    cohortNote={refusal === null ? null : COHORT_REFUSAL_TEXT[refusal]}
                    onJupiter={jupiter === null ? null : () => setDrawer(true)}
                    baseline={lab.baseline}
                    onPinBaseline={() => {
                      if (lab.current !== null) lab.pinBaseline(lab.current);
                    }}
                    onClearBaseline={lab.clearBaseline}
                    onRerunBaseline={() => void lab.rerunBaseline()}
                  />
                )}
              </div>
            </div>
          )}
          {front.kind === "copy" && (
            <div className="copy-front">
              <CopyForm key={front.wallet ?? ""} source={source} now={lab.now} initialWallet={front.wallet} onRun={startCopy} onBack={() => setFront({ kind: "lab" })} />
            </div>
          )}
          {front.kind === "editor" && (
            <EditorPane
              source={source}
              draft={front.draft}
              problem={front.problem}
              running={lab.run.status === "running"}
              steps={lab.run.status === "running" ? lab.run.steps : []}
              referenceOpen={referenceOpen}
              onChange={onDraftChange}
              onRun={() => void runEditor()}
              onCancel={lab.cancel}
              onBack={() => setFront({ kind: "lab" })}
              onToggleReference={() => setReferenceOpen((open) => !open)}
            />
          )}
        </main>
        <footer className="foot">
          <Credit />
          <a className="credit" href="https://developers.jup.ag" target="_blank" rel="noreferrer">Powered by Jupiter</a>
          <p className="foot-note">Returns, fees and fills are GeckoStrategy computations, not CoinGecko fields.</p>
        </footer>
        {drawer && jupiter !== null && lab.current && (
          <JupiterDrawer result={lab.current.result} jupiter={jupiter} sourceKind={source.kind} onClose={closeDrawer} />
        )}
      </div>
    </div>
  );
}
