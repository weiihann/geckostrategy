/** The version thread: every run of this idea, each saying what changed from the version before it. */
import { Loader2 } from "lucide-react";
import type { Version } from "../useLab";
import { describeChange, versionLabel } from "../describe";
import { pct } from "../../../src/core/format";

interface Props {
  readonly versions: readonly Version[];
  readonly currentN: number | null;
  readonly onSelect: (n: number) => void;
}

/** The price a percent stop is measured from: this run's first fill, else its parent's. */
function entryPriceOf(v: Version, versions: readonly Version[]): number | null {
  if (v.result) return v.result.trades[0]?.buys[0]?.marketPrice ?? v.result.candles[0]?.[1] ?? null;
  const parent = versions.find((p) => p.n === v.parent);
  return parent?.result?.trades[0]?.buys[0]?.marketPrice ?? null;
}

export function VersionThread({ versions, currentN, onSelect }: Props) {
  if (versions.length === 0) return null;
  return (
    <section className="versions" aria-label="Versions">
      <div className="vhead"><span className="eyebrow">Versions · {versions.length}</span></div>
      <ol>
        {versions.map((v) => {
          const running = v.result === null;
          const parent = versions.find((p) => p.n === v.parent) ?? null;
          const change = parent ? describeChange(parent.draft, v.draft, entryPriceOf(v, versions)) : [];
          const m = v.result?.metrics;
          return (
            <li key={v.n}>
              <button type="button" className="ver" aria-current={v.n === currentN} onClick={() => { if (!running) onSelect(v.n); }} disabled={running}>
                <span className="ver-top">
                  <span className="ver-name">v{v.n} · {versionLabel(v.draft)}</span>
                  {running
                    ? <span className="chip-run"><Loader2 size={11} className="spin" />Testing</span>
                    : m && <span className={`chip-pnl ${m.pnlPct < 0 ? "loss" : "gain"}`}>{pct(m.pnlPct)}</span>}
                </span>
                <span className="ver-sent">{v.text}</span>
                {change.length > 0 && (
                  <span className="ver-diff">Changed from v{v.parent}: {change.join(", ")}</span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
      <p className="fine dim">Each change stays as a version, so two compare side by side.</p>
    </section>
  );
}
