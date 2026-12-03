import { Pin, RotateCcw, X } from "lucide-react";
import { pct, usdAmount } from "../../../src/core/format";
import type { BaselineComparison, BaselineMismatchReason, DeltaTone } from "../useLab";
import { int, MINUS, usd } from "../text";

function formatPts(delta: number, digits = 1): string {
  const threshold = digits === 0 ? 0.5 : 0.05;
  if (Math.abs(delta) < threshold) return digits === 0 ? "0 pts" : "0.0 pts";
  const sign = delta < 0 ? MINUS : "+";
  const body = digits === 0 ? String(Math.round(Math.abs(delta))) : Math.abs(delta).toFixed(digits);
  return `${sign}${body} pts`;
}

function formatTradesDelta(delta: number): string {
  if (delta === 0) return "0";
  return `${delta < 0 ? MINUS : "+"}${int(Math.abs(delta))}`;
}

function formatCostsDelta(delta: number): string {
  if (Math.abs(delta) < 0.005) return "$0.00";
  return `${delta < 0 ? MINUS : "+"}${usdAmount(Math.abs(delta))}`;
}

function toneClass(tone: DeltaTone): string {
  if (tone === "better") return "gain";
  if (tone === "worse") return "loss";
  return "flat";
}

function mismatchCopy(reason: BaselineMismatchReason, symbol: string, poolName: string): string {
  if (reason === "pool" || reason === "pool_and_period") {
    return `Comparison needs the same token and period. Pinned baseline used ${poolName}.`;
  }
  if (reason === "token" || reason === "token_and_period") {
    return `Comparison needs the same token and period. Pinned baseline is on ${symbol}.`;
  }
  return "Comparison needs the same token and period.";
}

interface Props {
  readonly comparison: BaselineComparison;
  readonly showOverlay: boolean;
  readonly onToggleOverlay: () => void;
  readonly onClear: () => void;
  readonly onRerun: () => void;
}

export function CompareBar({ comparison, showOverlay, onToggleOverlay, onClear, onRerun }: Props) {
  if (comparison.kind === "mismatch") {
    return (
      <section className="cmp-bar mismatch" aria-label="Baseline comparison">
        <div className="cmp-msg">
          <Pin size={14} aria-hidden="true" />
          <span>{mismatchCopy(comparison.reason, comparison.baseline.symbol, comparison.baseline.poolName)}</span>
        </div>
        <div className="cmp-actions">
          <button type="button" className="cmp-btn rerun" onClick={onRerun}>
            <RotateCcw size={13} aria-hidden="true" />
            Rerun baseline
          </button>
          <button type="button" className="cmp-btn" onClick={onClear}>
            <X size={13} aria-hidden="true" />
            Clear baseline
          </button>
        </div>
      </section>
    );
  }

  const { baseline, netReturnPct, drawdownDepthPct, trades, costsUsd, beatPct } = comparison;
  const cols = beatPct === null ? 4 : 5;

  return (
    <section className="cmp-bar" aria-label="Baseline comparison">
      <div className="cmp-head">
        <div className="cmp-title">
          <Pin size={13} aria-hidden="true" />
          <span className="cmp-kicker">vs baseline</span>
          <span className="cmp-say" title={baseline.sentence}>{baseline.sentence}</span>
        </div>
        <div className="cmp-actions">
          <button
            type="button"
            className="cmp-btn toggle"
            aria-pressed={showOverlay}
            onClick={onToggleOverlay}
          >
            <span className="cmp-swatch" aria-hidden="true" />
            Baseline line
          </button>
          <button type="button" className="cmp-btn" onClick={onClear}>
            <X size={13} aria-hidden="true" />
            Clear baseline
          </button>
        </div>
      </div>
      <div className="cmp-grid" data-cols={cols}>
        <div className="cmp-stat">
          <div className="cmp-l">Net return</div>
          <div className={`cmp-v ${toneClass(netReturnPct.tone)}`}>{formatPts(netReturnPct.delta)}</div>
          <div className="cmp-sub">was {pct(netReturnPct.baseline)}</div>
        </div>
        <div className="cmp-stat">
          <div className="cmp-l">Worst drawdown</div>
          <div className={`cmp-v ${toneClass(drawdownDepthPct.tone)}`}>{formatPts(drawdownDepthPct.delta)}</div>
          <div className="cmp-sub">was {drawdownDepthPct.baseline.toFixed(1)}%</div>
        </div>
        <div className="cmp-stat">
          <div className="cmp-l">Trades</div>
          <div className={`cmp-v ${toneClass(trades.tone)}`}>{formatTradesDelta(trades.delta)}</div>
          <div className="cmp-sub">was {int(trades.baseline)}</div>
        </div>
        <div className="cmp-stat">
          <div className="cmp-l">Fees and impact</div>
          <div className={`cmp-v ${toneClass(costsUsd.tone)}`}>{formatCostsDelta(costsUsd.delta)}</div>
          <div className="cmp-sub">was {usd(costsUsd.baseline)}</div>
        </div>
        {beatPct !== null && (
          <div className="cmp-stat">
            <div className="cmp-l">Beat random</div>
            <div className={`cmp-v ${toneClass(beatPct.tone)}`}>{formatPts(beatPct.delta, 0)}</div>
            <div className="cmp-sub">was {int(beatPct.baseline)}%</div>
          </div>
        )}
      </div>
    </section>
  );
}
