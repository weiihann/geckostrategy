import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Layers, Orbit } from "lucide-react";
import type { RunResult } from "../../../src/core/result";
import { pct, usdAmount } from "../../../src/core/format";
import { EventTimeline } from "./EventTimeline";
import { DataUsed } from "./DataUsed";
import { Notes } from "./Notes";
import { ReplayStage } from "./ReplayStage";
import { int, usd } from "../text";

const REDUCED = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function usePlayhead(key: string) {
  const [t, setT] = useState(1);
  const [playing, setPlaying] = useState(false);
  const raf = useRef(0);
  const play = useCallback(() => {
    cancelAnimationFrame(raf.current);
    if (REDUCED) { setT(1); setPlaying(false); return; }
    setPlaying(true);
    setT(0);
    const start = performance.now();
    const dur = 3600;
    const tick = (now: number) => {
      const k = Math.min(1, (now - start) / dur);
      const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      setT(e);
      if (k < 1) raf.current = requestAnimationFrame(tick);
      else setPlaying(false);
    };
    raf.current = requestAnimationFrame(tick);
  }, []);
  useEffect(() => {
    play();
    return () => cancelAnimationFrame(raf.current);
  }, [key, play]);
  const scrub = useCallback((v: number) => {
    cancelAnimationFrame(raf.current);
    setPlaying(false);
    setT(Math.min(1, Math.max(0, v)));
  }, []);
  return { t, playing, play, scrub };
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

function RiskStrip({ r }: { r: RunResult }) {
  const m = r.metrics;
  const days = Math.round((r.period.to - r.period.from) / 86_400_000);
  return (
    <div className="risk">
      <div className="stat"><div className="l">Worst drawdown</div><div className={`v ${m.maxDrawdownPct < 0 ? "loss" : ""}`}>{pct(m.maxDrawdownPct)}</div></div>
      <div className="stat"><div className="l">Time in the market</div><div className="v">{Math.round((days * m.timeInMarketPct) / 100)} of {int(days)} days</div></div>
      <div className="stat"><div className="l">Stops hit</div><div className="v">{int(m.stopsHit)} of {int(m.trades)} trade{m.trades === 1 ? "" : "s"}</div></div>
      <div className="stat" title={`Fees ${usd(m.feesUsd)}, impact ${usd(m.impactUsd)}`}>
        <div className="l">Fees and impact</div>
        <div className="v">{usd(m.feesUsd + m.impactUsd)}</div>
        <div className="sub">{usd(m.feesUsd)} fees · {usd(m.impactUsd)} impact</div>
      </div>
    </div>
  );
}

interface Props {
  readonly result: RunResult;
  readonly playKey: string;
  readonly whatIf?: ReactNode;
  /** Opens the Jupiter drawer. Null when the plan rests no order, so no action shows. */
  readonly onJupiter: (() => void) | null;
  /** Starts the survivorship check on other tokens. Null when the plan cannot move to other tokens, and `cohortNote` then says why. */
  readonly onCohort: (() => void) | null;
  readonly cohortNote: string | null;
  readonly cohortOpen: boolean;
}

export function ResultView({ result, playKey, whatIf, onJupiter, onCohort, cohortNote, cohortOpen }: Props) {
  const { t, playing, play, scrub } = usePlayhead(playKey);
  const credits = result.credits > 0 ? ` · ${int(result.credits)} CoinGecko credit${result.credits === 1 ? "" : "s"}` : "";
  return (
    <div className="result">
      <div className="rhead">
        <span className="eyebrow">Tested · {result.token.symbol} · {result.token.pool.name}</span>
        <span className="rhead-actions">
          {cohortNote !== null ? <span className="fine">{cohortNote}</span> : onCohort !== null && (
            <button type="button" className="btn quiet" aria-pressed={cohortOpen} onClick={onCohort}><Layers size={14} aria-hidden="true" />Test on similar tokens</button>
          )}
          {onJupiter !== null && (
            <button type="button" className="btn quiet" onClick={onJupiter}><Orbit size={14} aria-hidden="true" />Trade on Jupiter</button>
          )}
        </span>
      </div>
      <Verdict r={result} />
      <ReplayStage result={result} t={t} playing={playing} onScrub={scrub} onPlay={play} />
      {whatIf}
      <EventTimeline result={result} t={t} />
      <RiskStrip r={result} />
      <div className="rdisclosures">
        <Notes result={result} />
        <DataUsed provenance={result.provenance ?? []} />
      </div>
      <p className="fine dim">Run {result.id.slice(0, 8)} · engine {result.engine.slice(0, 8)}{credits}</p>
    </div>
  );
}
