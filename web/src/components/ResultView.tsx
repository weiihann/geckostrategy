import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Link2, Orbit } from "lucide-react";
import type { Note, RunResult } from "../../../src/core/result";
import { pct, usdAmount } from "../../../src/core/format";
import { shareUrlOf } from "../labUrl";
import { EventTimeline } from "./EventTimeline";
import { DataUsed } from "./DataUsed";
import { Notes } from "./Notes";
import { ReplayStage } from "./ReplayStage";
import { int, usd } from "../text";

export type ReplayOrigin = "fresh" | "reopened";
export type AnalysisTab = "whatif" | "cohort";

const DEFAULT_TITLE = "GeckoStrategy · test a trading idea on real Solana prices";
const FRESH_REVEAL_MS = 1100;
const REPLAY_MS = 2000;
const REDUCED = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function usePlayhead(key: string, origin: ReplayOrigin) {
  const [t, setT] = useState(origin === "fresh" && !REDUCED ? 0 : 1);
  const [playing, setPlaying] = useState(false);
  const raf = useRef(0);
  const tRef = useRef(t);
  const playingRef = useRef(false);

  const stop = useCallback(() => {
    cancelAnimationFrame(raf.current);
    playingRef.current = false;
    setPlaying(false);
  }, []);

  const animate = useCallback((fromT: number, durMs: number) => {
    cancelAnimationFrame(raf.current);
    playingRef.current = true;
    setPlaying(true);
    tRef.current = fromT;
    setT(fromT);
    const start = performance.now();
    const tick = (now: number) => {
      const k = Math.min(1, (now - start) / durMs);
      const e = fromT === 0 ? (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2) : k;
      const next = fromT + (1 - fromT) * e;
      tRef.current = next;
      setT(next);
      if (k < 1) {
        raf.current = requestAnimationFrame(tick);
      } else {
        playingRef.current = false;
        setPlaying(false);
      }
    };
    raf.current = requestAnimationFrame(tick);
  }, []);

  useEffect(() => {
    if (origin === "fresh" && !REDUCED) {
      animate(0, FRESH_REVEAL_MS);
    } else {
      stop();
      tRef.current = 1;
      setT(1);
    }
    return () => {
      cancelAnimationFrame(raf.current);
      playingRef.current = false;
    };
  }, [key, origin, animate, stop]);

  const toggle = useCallback(() => {
    if (playingRef.current) {
      stop();
      return;
    }
    const startT = tRef.current >= 0.999 ? 0 : tRef.current;
    const dur = Math.max(200, Math.round((1 - startT) * REPLAY_MS));
    animate(startT, dur);
  }, [animate, stop]);

  const scrub = useCallback(
    (v: number) => {
      stop();
      const clamped = Math.min(1, Math.max(0, v));
      tRef.current = clamped;
      setT(clamped);
    },
    [stop],
  );

  return { t, playing, toggle, scrub };
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const box = document.createElement("textarea");
    box.value = text;
    box.setAttribute("readonly", "");
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.appendChild(box);
    box.select();
    const ok = document.execCommand("copy");
    box.remove();
    return ok;
  } catch {
    return false;
  }
}

function Verdict({ r }: { r: RunResult }) {
  const m = r.metrics;
  const days = Math.round((r.period.to - r.period.from) / 86_400_000);
  const tone = m.pnlUsd < 0 ? "loss" : "gain";
  return (
    <div className="verdict">
      <div className={`pnl ${tone}`}>
        <span className="usd">{m.pnlUsd < 0 ? `\u2212${usdAmount(-m.pnlUsd)}` : `+${usdAmount(m.pnlUsd)}`}</span>
        <span className="pcts">{pct(m.pnlPct)}</span>
      </div>
      <div className="vs">
        <span>Holding <b>{r.token.symbol}</b> over the same {int(days)} days <b className={m.holdPct < 0 ? "loss" : "gain"}>{pct(m.holdPct)}</b></span>
      </div>
    </div>
  );
}

function WarnCallout({ warnings }: { readonly warnings: readonly Note[] }) {
  if (warnings.length === 0) return null;
  return (
    <aside className="warn-callout" role="note" aria-label="Warnings">
      <AlertTriangle size={16} aria-hidden="true" />
      {warnings.length === 1 ? (
        <p>{warnings[0]!.text}</p>
      ) : (
        <ul>
          {warnings.map((w) => (
            <li key={w.code}>{w.text}</li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function RiskStrip({ r }: { r: RunResult }) {
  const m = r.metrics;
  const days = Math.round((r.period.to - r.period.from) / 86_400_000);
  return (
    <div className="risk">
      <div className="stat"><div className="l">Worst drawdown</div><div className={`v ${m.maxDrawdownPct < 0 ? "loss" : ""}`}>{pct(m.maxDrawdownPct)}</div></div>
      <div className="stat"><div className="l">Time in the market</div><div className="v">{Math.round((days * m.timeInMarketPct) / 100)} of {int(days)} days</div></div>
      <div className="stat"><div className="l">Stops hit</div><div className="v">{int(m.stopsHit)} of {int(m.trades)} trade{m.trades === 1 ? "" : "s"}</div></div>
      <div className="stat">
        <div className="l">Fees and impact</div>
        <div className="v">{usd(m.feesUsd + m.impactUsd)}</div>
        <div className="sub">{usd(m.feesUsd)} fees · {usd(m.impactUsd)} impact</div>
      </div>
    </div>
  );
}

/** Matched-height placeholder while a `?run=` link loads, so the page mounts at once without a layout jump. */
export function StrategyCardSkeleton() {
  return (
    <section className="card compact skel-card" aria-hidden="true">
      <div className="skel-bar" style={{ width: "36%", height: "12px" }} />
      <div className="skel-tok">
        <span className="skel-disc" />
        <div className="skel-stack">
          <div className="skel-bar" style={{ width: "54%", height: "14px" }} />
          <div className="skel-bar" style={{ width: "72%", height: "12px" }} />
        </div>
      </div>
      <div className="skel-lines">
        <div className="skel-bar" style={{ width: "82%", height: "13px" }} />
        <div className="skel-bar" style={{ width: "68%", height: "13px" }} />
        <div className="skel-bar" style={{ width: "58%", height: "13px" }} />
      </div>
    </section>
  );
}

/** Matched-height placeholder for ResultView while a `?run=` link loads. */
export function ResultSkeleton() {
  return (
    <div className="result rskel" aria-busy="true" aria-label="Loading saved run">
      <div className="rhead">
        <div className="skel-bar" style={{ width: "180px", height: "12px" }} />
        <div className="skel-bar" style={{ width: "96px", height: "32px", borderRadius: "999px" }} />
      </div>
      <div className="verdict">
        <div className="skel-bar" style={{ width: "210px", height: "42px", borderRadius: "10px" }} />
        <div className="skel-bar" style={{ width: "240px", height: "16px" }} />
      </div>
      <div className="stage rskel-stage">
        <span className="spinner" aria-hidden="true" />
      </div>
      <div className="scrub rskel-scrub">
        <div className="skel-bar" style={{ width: "86px", height: "40px", borderRadius: "10px" }} />
        <div className="skel-bar" style={{ flex: 1, height: "6px" }} />
        <div className="skel-bar" style={{ width: "190px", height: "16px" }} />
      </div>
      <div className="risk">
        {[62, 74, 56, 68].map((w, i) => (
          <div key={i} className="stat">
            <div className="skel-bar" style={{ width: `${w}%`, height: "11px" }} />
            <div className="skel-bar" style={{ width: `${Math.min(92, w + 16)}%`, height: "20px", marginTop: "8px" }} />
          </div>
        ))}
      </div>
    </div>
  );
}

interface Props {
  readonly result: RunResult;
  readonly sentence: string;
  readonly playKey: string;
  readonly origin: ReplayOrigin;
  readonly whatIf: ReactNode;
  readonly renderCohort: (open: boolean) => ReactNode;
  /** Non-null when the plan cannot move to other tokens; disables the Similar tokens tab with this reason. */
  readonly cohortNote: string | null;
  /** Opens the Jupiter drawer. Null when the plan rests no order, so no action shows. */
  readonly onJupiter: (() => void) | null;
}

export function ResultView({ result, sentence, playKey, origin, whatIf, renderCohort, cohortNote, onJupiter }: Props) {
  const { t, playing, toggle, scrub } = usePlayhead(playKey, origin);
  const [tabState, setTabState] = useState<{ readonly runId: string; readonly tab: AnalysisTab }>({ runId: result.id, tab: "whatif" });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimer = useRef(0);
  const panelId = useId();

  const activeTab: AnalysisTab = tabState.runId === result.id && cohortNote === null ? tabState.tab : "whatif";
  const copied = copiedId === result.id;
  const warnings = result.notes.filter((n) => n.level === "warn");
  const credits = result.credits > 0 ? ` · ${int(result.credits)} CoinGecko credit${result.credits === 1 ? "" : "s"}` : "";

  useEffect(() => {
    document.title = `${result.token.symbol} ${pct(result.metrics.pnlPct)} vs holding ${pct(result.metrics.holdPct)} · GeckoStrategy`;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [result.token.symbol, result.metrics.pnlPct, result.metrics.holdPct]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const onCopyLink = useCallback(() => {
    const url = shareUrlOf(result.id, sentence);
    void copyText(url).then((ok) => {
      if (!ok) return;
      setCopiedId(result.id);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedId(null), 1500);
    });
  }, [result.id, sentence]);

  return (
    <div className="result">
      <div className="rhead">
        <span className="eyebrow">Tested · {result.token.symbol} · {result.token.pool.name}</span>
        <span className="rhead-actions">
          <button
            type="button"
            className={copied ? "btn quiet copied" : "btn quiet"}
            onClick={onCopyLink}
            aria-label={copied ? "Link copied" : "Copy link"}
          >
            {copied ? <Check size={14} strokeWidth={2.4} aria-hidden="true" /> : <Link2 size={14} aria-hidden="true" />}
            {copied ? "Link copied" : "Copy link"}
          </button>
          {onJupiter !== null && (
            <button type="button" className="btn quiet" onClick={onJupiter}><Orbit size={14} aria-hidden="true" />Trade on Jupiter</button>
          )}
        </span>
      </div>
      <Verdict r={result} />
      <WarnCallout warnings={warnings} />
      <ReplayStage result={result} t={t} playing={playing} onScrub={scrub} onTogglePlay={toggle} />
      <RiskStrip r={result} />
      <section className="analysis" aria-label="Analysis">
        <div className="analysis-head">
          <div className="analysis-tabs" role="tablist" aria-label="Strategy analysis">
            <button
              type="button"
              role="tab"
              id={`${panelId}-whatif-tab`}
              aria-selected={activeTab === "whatif"}
              aria-controls={`${panelId}-whatif-panel`}
              className="analysis-tab"
              onClick={() => setTabState({ runId: result.id, tab: "whatif" })}
            >
              Nearby values
            </button>
            <button
              type="button"
              role="tab"
              id={`${panelId}-cohort-tab`}
              aria-selected={activeTab === "cohort"}
              aria-controls={`${panelId}-cohort-panel`}
              className="analysis-tab"
              disabled={cohortNote !== null}
              aria-describedby={cohortNote !== null ? `${panelId}-cohort-reason` : undefined}
              onClick={() => {
                if (cohortNote === null) setTabState({ runId: result.id, tab: "cohort" });
              }}
            >
              Similar tokens
            </button>
          </div>
          {cohortNote !== null && (
            <p id={`${panelId}-cohort-reason`} className="analysis-reason">{cohortNote}</p>
          )}
        </div>
        <div
          id={`${panelId}-whatif-panel`}
          role="tabpanel"
          aria-labelledby={`${panelId}-whatif-tab`}
          hidden={activeTab !== "whatif"}
        >
          {whatIf}
        </div>
        {cohortNote === null && (
          <div
            id={`${panelId}-cohort-panel`}
            role="tabpanel"
            aria-labelledby={`${panelId}-cohort-tab`}
            hidden={activeTab !== "cohort"}
          >
            {renderCohort(activeTab === "cohort")}
          </div>
        )}
      </section>
      <EventTimeline result={result} t={t} />
      <div className="rdisclosures">
        <Notes result={result} />
        <DataUsed provenance={result.provenance ?? []} />
      </div>
      <p className="fine dim">Run {result.id.slice(0, 8)} · engine {result.engine.slice(0, 8)}{credits}</p>
    </div>
  );
}
