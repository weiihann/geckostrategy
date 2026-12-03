import { useEffect, useRef, useState } from "react";
import type { Cohort, CohortRow, CohortToken } from "../../../src/core/cohort";
import { compactUsd, pct } from "../../../src/core/format";
import type { RunResult } from "../../../src/core/result";
import type { DataSource } from "../data/source";
import { dayShort, int, plural, share } from "../text";

type State = { readonly status: "loading" } | { readonly status: "ready"; readonly cohort: Cohort | null } | { readonly status: "error"; readonly message: string };

interface Props {
  readonly source: DataSource;
  readonly result: RunResult;
  /** Whether the panel's tab is showing. The first show starts the check, and every later show reads its answer. */
  readonly open: boolean;
  readonly onGrid: () => void;
  /** Opens the row's token in full. */
  readonly onOpenRow: (row: CohortRow) => void;
}

const tone = (x: number) => (x < 0 ? "loss" : "gain");

function Token({ token }: { token: CohortToken }) {
  return (
    <>
      {token.image !== null ? <img className="cohort-disc" src={token.image} alt="" loading="lazy" /> : <span className="cohort-disc" aria-hidden="true" />}
      <span>{token.symbol}</span>
    </>
  );
}

/** Why each left-out pool was left out, one reason with its count. */
function leftOutFor(rows: readonly CohortRow[]): string | null {
  const counts = new Map<string, number>();
  for (const r of rows) if (r.kind === "left_out") counts.set(r.why, (counts.get(r.why) ?? 0) + 1);
  if (counts.size === 0) return null;
  const reasons = [...counts].map(([why, n]) => `${n} ${why.charAt(0).toLowerCase() + why.slice(1).replace(/\.$/, "")}`);
  return `${plural(rows.filter((r) => r.kind === "left_out").length, "pool")} left out: ${reasons.join(", ")}.`;
}

export function CohortPanel({ source, result, open, onGrid, onOpenRow }: Props) {
  const [state, setState] = useState<State>({ status: "loading" });
  const started = useRef(false);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open || started.current) return;
    started.current = true;
    stop.current = new AbortController();
    source.cohort(result, stop.current.signal).then(
      (cohort) => setState({ status: "ready", cohort }),
      (error: unknown) => setState({ status: "error", message: error instanceof Error ? error.message : String(error) }),
    );
  }, [source, result, open]);

  // The check goes on while another tab shows, and stops only when this result leaves the page.
  useEffect(() => () => stop.current?.abort(), []);

  if (!open) return null;
  const head = (
    <div className="cohort-head">
      <span className="thead">Similar tokens</span>
      <button type="button" className="btn quiet" onClick={onGrid}>Nearby values</button>
    </div>
  );
  if (state.status === "loading") {
    return (
      <section className="whatif cohort" aria-busy="true">
        {head}
        <p className="cohort-load">Testing the idea on tokens CoinGecko files with yours, and looking for ones that died. This takes about half a minute.</p>
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section className="whatif cohort">
        {head}
        <p className="fine">{state.message}</p>
      </section>
    );
  }
  const { cohort } = state;
  if (cohort === null) return null;
  const s = cohort.summary;
  const shown = cohort.rows.filter((r) => r.kind !== "left_out");
  const leftOut = leftOutFor(cohort.rows);
  const credits = cohort.credits === 0 ? "Cost no CoinGecko credits, every page was cached." : `Cost ${int(cohort.credits)} CoinGecko credit${cohort.credits === 1 ? "" : "s"}.`;
  return (
    <section className="whatif cohort" aria-busy="false">
      {head}
      <div className="cohort-stats">
        <div className="stat"><div className="l">Median return</div><div className={`v ${s.medianPct === null ? "" : tone(s.medianPct)}`}>{s.medianPct === null ? "\u2013" : pct(s.medianPct)}</div><div className="sub">{plural(s.tested, "token")} tested</div></div>
        <div className="stat"><div className="l">Beat holding</div><div className="v">{int(s.beatHold)} of {int(s.tested)}</div><div className="sub">{share(s.beatHold, s.tested)}</div></div>
        <div className="stat"><div className="l">Best</div><div className={`v ${s.best === null ? "" : tone(s.best.pct)}`}>{s.best === null ? "\u2013" : `${s.best.symbol} ${pct(s.best.pct)}`}</div></div>
        <div className="stat"><div className="l">Worst</div><div className={`v ${s.worst === null ? "" : tone(s.worst.pct)}`}>{s.worst === null ? "\u2013" : `${s.worst.symbol} ${pct(s.worst.pct)}`}</div></div>
        <div className="stat"><div className="l">Died in the period</div><div className={`v ${s.died > 0 ? "loss" : ""}`}>{int(s.died)}</div><div className="sub">of {int(s.tested)} tested</div></div>
      </div>
      <p className="cohort-gap">{s.gap}</p>
      <table className="cohort-rows">
        <thead>
          <tr><th scope="col">Token</th><th scope="col" className="num">Return</th><th scope="col" className="num">Holding</th><th scope="col" className="num">Trades</th><th scope="col">Pool</th></tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const name = `${r.token.name} on ${r.pool.dex}`;
            const liquidity = r.pool.liquidityUsd === null ? "no liquidity figure" : `${compactUsd(r.pool.liquidityUsd)} today`;
            return (
              <tr key={r.pool.address}>
                <td>
                  <button type="button" className="cohort-sym" onClick={() => onOpenRow(r)} aria-label={`Open ${r.token.symbol} in full`} title={`Open ${name} in full`}>
                    <Token token={r.token} />
                    {r.origin === "own" && <span className="tag">Yours</span>}
                  </button>
                  <span className="cohort-sub">{name}</span>
                </td>
                {r.kind === "tested" ? (
                  <>
                    <td className={`num ${tone(r.pnlPct)}`}>{pct(r.pnlPct)}</td>
                    <td className={`num ${tone(r.holdPct)}`}>{pct(r.holdPct)}</td>
                    <td className="num">{int(r.trades)}</td>
                    <td>
                      {r.diedAt === null ? liquidity : <span className="loss">Died {dayShort(r.diedAt)}</span>}
                      <span className="cohort-sub">{r.diedAt === null ? "" : `${liquidity} · `}{r.ageDays === null ? "" : `${plural(r.ageDays, "day")} old at the start`}</span>
                    </td>
                  </>
                ) : (
                  <td className="dim" colSpan={4}>{r.why}</td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {leftOut !== null && <p className="fine">{leftOut}</p>}
      <p className="fine">{cohort.selection}</p>
      <p className="fine">{cohort.limits}</p>
      <p className="fine">{[cohort.approx, credits].filter((x) => x !== null).join(" ")}</p>
    </section>
  );
}
