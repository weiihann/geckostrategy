import type { RunResult, SplitRegime } from "../../../src/core/result";
import { pct } from "../../../src/core/format";
import { formatSingleWinnerNote } from "../../../src/engine/splits";
import { dayShort, plural } from "../text";

export const MIN_SPLIT_DAYS = 15;
export const MIN_SPLIT_TRADES = 3;
const DAY_MS = 86_400_000;
const ZERO_EPS = 1e-9;

const REGIME_TEXT: Readonly<Record<SplitRegime, string>> = {
  up: "Up",
  down: "Down",
  flat: "Flat",
};

export function shouldShowPeriodSplit(result: Pick<RunResult, "period" | "metrics" | "splits">): boolean {
  if (result.splits === undefined || result.splits.length !== 3) return false;
  if (result.period.to - result.period.from < MIN_SPLIT_DAYS * DAY_MS) return false;
  if (result.metrics.trades < MIN_SPLIT_TRADES) return false;
  return true;
}

export function PeriodSplit({ result }: { readonly result: RunResult }) {
  if (!shouldShowPeriodSplit(result) || result.splits === undefined) return null;
  const singleNote = formatSingleWinnerNote(result.splits);
  return (
    <section className="period-split" aria-label="Across the period">
      <div className="ps-head">
        <span className="eyebrow">Across the period</span>
        <span className="ps-boundary">Each window starts flat.</span>
      </div>
      <div className="ps-grid">
        {result.splits.map((w) => {
          const tone = w.pnlPct > ZERO_EPS ? "gain" : w.pnlPct < -ZERO_EPS ? "loss" : "";
          return (
            <div key={w.from} className="ps-cell">
              <div className="ps-top">
                <span className="ps-dates">{dayShort(w.from)} to {dayShort(w.to)}</span>
                <span className={`ps-regime ${w.regime}`}>{REGIME_TEXT[w.regime]}</span>
              </div>
              <div className="ps-nums">
                <span className={`ps-pnl ${tone}`}>{pct(w.pnlPct)}</span>
                <span className="ps-hold">vs {pct(w.holdPct)} holding</span>
              </div>
              <div className="ps-trades">{plural(w.trades, "trade")}</div>
            </div>
          );
        })}
      </div>
      {singleNote !== null && <p className="ps-note">{singleNote}</p>}
    </section>
  );
}
