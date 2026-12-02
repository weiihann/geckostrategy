/** The verdict, the replay, the timeline with its notes, and the risk strip for one finished run. */
import { useCallback, useEffect, useRef, useState } from "react";
import { FlaskConical, Link2, ArrowUpRight } from "lucide-react";
import type { RunResult } from "../../../src/core/result";
import { pct, usdAmount } from "../../../src/core/format";
import { EventTimeline } from "./EventTimeline";
import { ReplayStage } from "./ReplayStage";
import { Credit } from "./Credit";
import { int, usd } from "../text";

const REDUCED = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** One rAF loop drives `t` from 0 to 1. Reduced motion jumps to the end. */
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
        <small>Fees and impact {usd(m.feesUsd + m.impactUsd)}</small>
        <Credit kind="computed" />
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
      <div className="stat"><div className="l">Fees and impact</div><div className="v">{usd(m.feesUsd + m.impactUsd)}</div></div>
      <div className="provrow"><Credit kind="computed" /></div>
    </div>
  );
}

interface Props {
  readonly result: RunResult;
  readonly playKey: string;
  readonly onStress?: () => void;
  readonly stressOpen?: boolean;
  readonly stressBusy?: boolean;
  readonly onJupiter?: () => void;
}

export function ResultView({ result, playKey, onStress, stressOpen, stressBusy, onJupiter }: Props) {
  const { t, playing, play, scrub } = usePlayhead(playKey);
  const [copied, setCopied] = useState(false);
  const link = `${location.origin}/r/${result.id}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };
  const credits = result.credits > 0 ? ` · ${int(result.credits)} CoinGecko credit${result.credits === 1 ? "" : "s"}` : "";
  return (
    <div className="result">
      <div className="rhead">
        <span className="eyebrow">Tested · {result.token.symbol} · {result.token.pool.name}</span>
        <div className="actions">
          <button type="button" className="btn" onClick={() => void copy()} title={link}>{copied ? <><Link2 size={14} />Link copied</> : <><Link2 size={14} />Copy link</>}</button>
          {onStress && <button type="button" className="btn" onClick={onStress} disabled={stressBusy} aria-expanded={stressOpen}><FlaskConical size={14} />{stressBusy ? "Stress testing" : "Stress test"}</button>}
          {onJupiter && <button type="button" className="btn primary" onClick={onJupiter}>Place on Jupiter<ArrowUpRight size={14} /></button>}
        </div>
      </div>
      <Verdict r={result} />
      <ReplayStage result={result} t={t} playing={playing} onScrub={scrub} onPlay={play} />
      <EventTimeline result={result} t={t} />
      <RiskStrip r={result} />
      <p className="fine dim">Run {result.id.slice(0, 8)} · engine {result.engine.slice(0, 8)} · prices: Data by CoinGecko API{credits}</p>
    </div>
  );
}
