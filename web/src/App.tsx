/** The app: composer on top, the strategy card on the left, the stage on the right. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TokenCandidate } from "../../src/core/result";
import { DEFAULT_PERIOD } from "../../src/core/strategy";
import type { Period } from "../../src/core/strategy";
import { setValue } from "../../src/parse";
import type { DataSource } from "./data/source";
import { useLab, type Tested } from "./useLab";
import { labUrl } from "./labUrl";
import { useResource, type Resource } from "./useResource";
import { levelsOf, undrawn } from "./levels";
import { periodShort } from "./describe";
import { Gecko } from "./Gecko";
import { Composer } from "./components/Composer";
import { StrategyCard } from "./components/StrategyCard";
import { PreviewStage } from "./components/PreviewStage";
import { ProgressSteps } from "./components/ProgressSteps";
import { ResultView } from "./components/ResultView";
import { Credit } from "./components/Credit";

type Phase = "empty" | "typing" | "running" | "result" | "error";

const ERROR_COPY: Record<string, (e: { readonly message: string }) => string> = {
  token_not_found: (e) => e.message,
  no_data: (e) => e.message,
  pool_mismatch: () => "That pool doesn't trade the token. Pick another pool on the card.",
  invalid_strategy: (e) => e.message,
  upstream: () => "CoinGecko didn't answer. Try again in a moment.",
  rate_limited: (e) => e.message,
};

function Header({ kind }: { kind: "demo" | "live" }) {
  return (
    <header className="top">
      <a className="brand" href="/" onClick={(e) => { e.preventDefault(); location.href = "/"; }}>
        <Gecko size={22} />
        GeckoStrategy
      </a>
      {kind === "demo" && <span className="badge demo">Demo data</span>}
    </header>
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
  const { parsed, completion } = lab;
  const token = parsed.draft.token;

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
  const blocked = parsed.refusals.length > 0 ? "Run waits until the part marked in red is reworded." : parsed.questions.length > 0 || !completion.ok ? "Run waits for the question on the card." : null;
  const unknown = token !== null && candidates.status === "ready" && candidates.data.length === 0;
  const unknownNote = unknown && token !== null ? (source.kind === "demo" ? `${token} isn't in this demo. Pick a token it ships with.` : `CoinGecko has no Solana pool for ${token}. Check the symbol or paste the mint address.`) : null;

  const phase: Phase = lab.run.status === "error" ? "error" : lab.run.status === "running" ? "running" : lab.current ? "result" : lab.text.trim() === "" ? "empty" : "typing";

  const runNow = useCallback(() => {
    if (!lab.canRun || !pool) return;
    void lab.runText(lab.text, pool);
  }, [lab, pool]);

  const onEditValue = useCallback((path: string, value: string) => {
    const next = setValue(lab.text, parsed, path, value);
    if (phase === "result" && lab.current !== null && lab.text === lab.current.text && pool) void lab.runText(next, pool);
    else lab.setText(next);
  }, [lab, parsed, phase, pool]);

  const onExample = useCallback((text: string) => {
    lab.setText(text);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("textarea.input")?.focus());
  }, [lab]);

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

  return (
    <div className="app" data-phase={phase}>
      <Header kind={source.kind} />
      <main className="page">
        <Composer
          value={lab.text}
          parsed={parsed}
          canRun={lab.canRun && pool !== null}
          note={unknownNote}
          hero={phase === "empty"}
          examples={source.examples}
          onChange={lab.setText}
          onRun={runNow}
          onExample={onExample}
        />
        {phase !== "empty" && (
          <div className="lab">
            <div className="left">
              <StrategyCard
                parsed={parsed}
                candidates={candidates}
                pool={pool}
                pickerOpen={lab.pickerOpen}
                examples={source.examples}
                kind={source.kind}
                compact={phase === "result"}
                tested={lab.current !== null && lab.current.text === lab.text}
                now={lab.now}
                onPool={lab.setPool}
                onPicker={lab.setPickerOpen}
                onEditValue={onEditValue}
              />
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
                  canRun={lab.canRun && pool !== null}
                />
              )}
              {phase === "running" && lab.run.status === "running" && (
                <ProgressSteps title="Testing the rule" steps={lab.run.steps} />
              )}
              {phase === "error" && lab.run.status === "error" && (
                <section className="stage error" role="alert">
                  <div className="stage-body">
                    <div className="stage-message">
                      <b>Couldn't run this</b>
                      <span>{(ERROR_COPY[lab.run.error.code] ?? ERROR_COPY.upstream!)(lab.run.error)}</span>
                      <button type="button" className="btn" onClick={lab.dismissError}>Back to the idea</button>
                    </div>
                  </div>
                </section>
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
          </footer>
        )}
      </main>
    </div>
  );
}
