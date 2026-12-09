import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Link2, Orbit, Pin } from "lucide-react";
import type { Note, RunResult } from "../../../src/core/result";
import { feeText } from "../../../src/core/fee";
import { pct, usdAmount, usdWholeAmount } from "../../../src/core/format";
import { presentBaseline } from "../../../src/engine";
import { shareUrlOf } from "../labUrl";
import { compareToBaseline, type PinnedBaseline } from "../useLab";
import { CompareBar } from "./CompareBar";
import { EventTimeline } from "./EventTimeline";
import { DataUsed } from "./DataUsed";
import { Notes } from "./Notes";
import { PeriodSplit } from "./PeriodSplit";
import { ReplayStage } from "./ReplayStage";
import { int, usd } from "../text";

export type ReplayOrigin = "fresh" | "reopened";
export type AnalysisTab = "whatif" | "cohort" | "montecarlo";

export function resolveAnalysisTab(
  tabState: { readonly runId: string; readonly tab: AnalysisTab },
  runId: string,
  cohortNote: string | null,
): AnalysisTab {
  if (tabState.runId !== runId) return "whatif";
  if (tabState.tab === "cohort" && cohortNote !== null) return "whatif";
  return tabState.tab;
}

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

const VISIBLE_WARNINGS = 2;

/** Severity order for the amber callout: unreliable fills and small samples first. */
const WARN_PRIORITY: Readonly<Record<string, number>> = {
  ambiguous_candle: 0,
  small_sample: 1,
  concentrated_gains: 2,
  no_supply: 3,
  chart_levels: 4,
  supply_total: 5,
  schedule_capped: 6,
  intents_capped: 7,
};
const DEFAULT_WARN_PRIORITY = 9;

function underwaterText(hours: number | undefined): string {
  if (hours === undefined) return "No data";
  if (hours <= 0) return "0 hours";
  const total = Math.max(1, Math.round(hours));
  const d = Math.floor(total / 24);
  const h = total % 24;
  if (d === 0) return `${total} hour${total === 1 ? "" : "s"}`;
  const dayPart = `${int(d)} day${d === 1 ? "" : "s"}`;
  return h === 0 ? dayPart : `${dayPart} ${h} hour${h === 1 ? "" : "s"}`;
}

function sortWarnings(notes: readonly Note[]): readonly Note[] {
  return notes
    .filter((n) => n.level === "warn")
    .sort((a, b) => (WARN_PRIORITY[a.code] ?? DEFAULT_WARN_PRIORITY) - (WARN_PRIORITY[b.code] ?? DEFAULT_WARN_PRIORITY));
}

function Verdict({ r }: { r: RunResult }) {
  const m = r.metrics;
  const days = Math.round((r.period.to - r.period.from) / 86_400_000);
  const tone = m.pnlUsd < 0 ? "loss" : "gain";
  const peakCash = Math.abs(m.maxInvestedUsd - Math.round(m.maxInvestedUsd)) < 0.005 ? usdWholeAmount(m.maxInvestedUsd) : usdAmount(m.maxInvestedUsd);
  const baseline = presentBaseline(r.baseline, r.trades.filter((t) => !t.open).length);
  return (
    <div className="verdict">
      <div className="verdict-main">
        <div className={`pnl ${tone}`}>
          <span className="usd">{m.pnlUsd < 0 ? `\u2212${usdAmount(-m.pnlUsd)}` : `+${usdAmount(m.pnlUsd)}`}</span>
          <span className="pcts">{pct(m.pnlPct)}</span>
        </div>
        <div className="vs">
          <span>Holding <b>{r.token.symbol}</b> over the same {int(days)} day{days === 1 ? "" : "s"} <b className={m.holdPct < 0 ? "loss" : "gain"}>{pct(m.holdPct)}</b></span>
          {m.maxInvestedUsd > 0 && (
            <span className="verdict-cap">Returns are on the peak cash the plan needed, {peakCash}.</span>
          )}
        </div>
      </div>
      {baseline !== null && (
        <p className={`verdict-baseline ${baseline.tone}`}>{baseline.text}</p>
      )}
    </div>
  );
}

function WarnCallout({ runId, warnings }: { readonly runId: string; readonly warnings: readonly Note[] }) {
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  if (warnings.length === 0) return null;
  const expanded = expandedFor === runId;
  const hiddenCount = Math.max(0, warnings.length - VISIBLE_WARNINGS);
  const shown = expanded ? warnings : warnings.slice(0, VISIBLE_WARNINGS);
  return (
    <aside className="warn-callout" role="note" aria-label="Warnings">
      <AlertTriangle size={16} aria-hidden="true" />
      <div className="warn-body">
        {shown.length === 1 ? (
          <p>{shown[0]!.text}</p>
        ) : (
          <ul>
            {shown.map((w) => (
              <li key={w.code}>{w.text}</li>
            ))}
          </ul>
        )}
        {hiddenCount > 0 && (
          <button
            type="button"
            className="warn-more"
            aria-expanded={expanded}
            onClick={() => setExpandedFor(expanded ? null : runId)}
          >
            {expanded ? "Show fewer" : `${hiddenCount} more`}
          </button>
        )}
      </div>
    </aside>
  );
}

function RiskStrip({ r }: { r: RunResult }) {
  const m = r.metrics;
  const days = Math.round((r.period.to - r.period.from) / 86_400_000);
  const marketDays = Math.round((days * m.timeInMarketPct) / 100);
  const marketSub =
    days > 0
      ? `In the market ${int(marketDays)} of ${int(days)} day${days === 1 ? "" : "s"}`
      : `In the market ${int(m.timeInMarketPct)}% of the period`;
  const worstTrade =
    m.worstTradePct === undefined
      ? { text: "No data", cls: "dim" }
      : m.worstTradePct === null
        ? { text: "No trades", cls: "dim" }
        : { text: pct(m.worstTradePct), cls: m.worstTradePct < 0 ? "loss" : "" };
  return (
    <div className="risk">
      <div className="stat">
        <div className="l">Worst drawdown</div>
        <div className={`v ${m.maxDrawdownPct < 0 ? "loss" : ""}`}>{pct(m.maxDrawdownPct)}</div>
      </div>
      <div className="stat">
        <div className="l">Longest underwater</div>
        <div className={`v ${m.maxUnderwaterHours === undefined ? "dim" : ""}`}>{underwaterText(m.maxUnderwaterHours)}</div>
        <div className="sub">{marketSub}</div>
      </div>
      <div className="stat">
        <div className="l">Worst trade</div>
        <div className={`v ${worstTrade.cls}`}>{worstTrade.text}</div>
      </div>
      <div className="stat">
        <div className="l">Stops hit</div>
        <div className="v">{int(m.stopsHit)} of {int(m.trades)} trade{m.trades === 1 ? "" : "s"}</div>
      </div>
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
        <div className="verdict-main">
          <div className="skel-bar" style={{ width: "210px", height: "42px", borderRadius: "10px" }} />
          <div className="skel-bar" style={{ width: "240px", height: "16px" }} />
        </div>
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
        {[62, 74, 56, 64, 68].map((w, i) => (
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
  readonly renderMonteCarlo: (open: boolean) => ReactNode;
  /** Non-null when the plan cannot move to other tokens; disables the Similar tokens tab with this reason. */
  readonly cohortNote: string | null;
  /** Opens the Jupiter drawer. Null when the plan rests no order, so no action shows. */
  readonly onJupiter: (() => void) | null;
  readonly baseline: PinnedBaseline | null;
  readonly onPinBaseline: () => void;
  readonly onClearBaseline: () => void;
  readonly onRerunBaseline: () => void;
}

export function ResultView({ result, sentence, playKey, origin, whatIf, renderCohort, renderMonteCarlo, cohortNote, onJupiter, baseline, onPinBaseline, onClearBaseline, onRerunBaseline }: Props) {
  const { t, playing, toggle, scrub } = usePlayhead(playKey, origin);
  const [showBaselineLine, setShowBaselineLine] = useState(true);
  const [tabState, setTabState] = useState<{ readonly runId: string; readonly tab: AnalysisTab }>({ runId: result.id, tab: "whatif" });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimer = useRef(0);
  const panelId = useId();

  const activeTab: AnalysisTab = resolveAnalysisTab(tabState, result.id, cohortNote);
  const copied = copiedId === result.id;
  const isPinned = baseline !== null && baseline.runId === result.id;
  const comparison = baseline !== null && !isPinned ? compareToBaseline(baseline, result) : null;
  const warnings = sortWarnings(result.notes);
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
        <span className="eyebrow">Tested · {result.token.symbol} · {result.token.pool.name}{result.token.pool.fee === null ? "" : ` · ${feeText(result.token.pool.fee)}`}</span>
        <span className="rhead-actions">
          <button
            type="button"
            className="btn quiet"
            aria-pressed={isPinned}
            onClick={isPinned ? onClearBaseline : onPinBaseline}
          >
            <Pin size={14} aria-hidden="true" />
            {isPinned ? "Pinned baseline" : "Pin as baseline"}
          </button>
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
      {comparison !== null && (
        <CompareBar comparison={comparison} showOverlay={showBaselineLine} onToggleOverlay={() => setShowBaselineLine((v) => !v)} onClear={onClearBaseline} onRerun={onRerunBaseline} />
      )}
      <WarnCallout runId={result.id} warnings={warnings} />
      <ReplayStage
        result={result}
        t={t}
        playing={playing}
        onScrub={scrub}
        onTogglePlay={toggle}
        baselineEquity={comparison?.kind === "ready" && showBaselineLine ? comparison.baseline.equity : null}
      />
      <RiskStrip r={result} />
      <PeriodSplit result={result} />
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
            <button
              type="button"
              role="tab"
              id={`${panelId}-montecarlo-tab`}
              aria-selected={activeTab === "montecarlo"}
              aria-controls={`${panelId}-montecarlo-panel`}
              className="analysis-tab"
              onClick={() => setTabState({ runId: result.id, tab: "montecarlo" })}
            >
              Monte Carlo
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
        <div
          id={`${panelId}-montecarlo-panel`}
          role="tabpanel"
          aria-labelledby={`${panelId}-montecarlo-tab`}
          hidden={activeTab !== "montecarlo"}
        >
          {renderMonteCarlo(activeTab === "montecarlo")}
        </div>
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
