/** The run's idea at nearby values of its two main settings. A cell's return is tinted against holding; a click runs it. */
import { useEffect, useState } from "react";
import type { WhatIf, WhatIfCell } from "../../../src/core/api";
import type { RunResult } from "../../../src/core/result";
import { pct } from "../../../src/core/format";
import { axisValue, standout } from "../../../src/whatif/grid";
import type { DataSource } from "../data/source";
import { plural } from "../text";

type State = { readonly status: "loading" } | { readonly status: "ready"; readonly grid: WhatIf | null } | { readonly status: "error"; readonly message: string };

/** The empty grid the cells fill, so the result below never jumps. */
const PLACEHOLDER = Array.from({ length: 5 }, (_, r) => r);

interface Props {
  readonly source: DataSource;
  readonly result: RunResult;
  /** The sentence that made the run. Each cell is it with two values changed. */
  readonly sentence: string;
  readonly onPick: (sentence: string) => void;
}

export function WhatIfGrid({ source, result, sentence, onPick }: Props) {
  const [state, setState] = useState<State>({ status: "loading" });
  useEffect(() => {
    const stop = new AbortController();
    setState({ status: "loading" });
    source.whatIf(result, sentence, stop.signal).then(
      (grid) => setState({ status: "ready", grid }),
      (error: unknown) => {
        if (!stop.signal.aborted) setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => stop.abort();
  }, [source, result, sentence]);

  if (state.status === "ready" && state.grid === null) return null;
  const grid = state.status === "ready" ? state.grid : null;
  const symbol = result.token.symbol;
  const say = grid === null ? null : standout(grid);

  return (
    <section className="whatif" aria-busy={state.status === "loading"}>
      <div className="thead">Nearby values</div>
      {state.status === "error" ? (
        <p className="fine">{state.message}</p>
      ) : (
        <>
          <table className="wi-grid">
            <thead>
              <tr>
                <th aria-hidden="true" />
                <th colSpan={grid?.cols.values.length ?? 5} scope="colgroup" className="wi-axis">{grid?.cols.label ?? "\u00a0"}</th>
              </tr>
              <tr>
                <th scope="col" className="wi-axis wi-corner">{grid?.rows.label ?? "\u00a0"}</th>
                {grid === null
                  ? PLACEHOLDER.map((c) => <th key={c} scope="col">{"\u00a0"}</th>)
                  : grid.cols.values.map((v, c) => <th key={v} scope="col" className={c === grid.cols.own ? "own" : undefined}>{axisValue(grid.cols, v)}</th>)}
              </tr>
            </thead>
            <tbody>
              {grid === null
                ? PLACEHOLDER.map((r) => (
                    <tr key={r}><th scope="row">{"\u00a0"}</th>{PLACEHOLDER.map((c) => <td key={c}><span className="wi-cell wait" /></td>)}</tr>
                  ))
                : grid.rows.values.map((rv, r) => (
                    <tr key={rv}>
                      <th scope="row" className={r === grid.rows.own ? "own" : undefined}>{axisValue(grid.rows, rv)}</th>
                      {grid.cols.values.map((cv, c) => {
                        const cell = grid.cells[r * grid.cols.values.length + c] ?? null;
                        const own = r === grid.rows.own && c === grid.cols.own;
                        const where = `${grid.rows.label} ${axisValue(grid.rows, rv)}, ${grid.cols.label} ${axisValue(grid.cols, cv)}`;
                        return <td key={cv}><Cell cell={cell} own={own} holdPct={grid.holdPct} where={where} onPick={onPick} /></td>;
                      })}
                    </tr>
                  ))}
            </tbody>
          </table>
          <p className="fine">
            {grid === null ? "\u00a0" : <>Green beats holding {symbol}, {pct(grid.holdPct)}. Yours is outlined.</>}
          </p>
          {say !== null && <p className="wi-say">{say}</p>}
          {grid?.approx && <p className="fine">{grid.approx}</p>}
        </>
      )}
    </section>
  );
}

function Cell({ cell, own, holdPct, where, onPick }: { cell: WhatIfCell | null; own: boolean; holdPct: number; where: string; onPick: (sentence: string) => void }) {
  if (cell === null) return <span className="wi-cell none" title={`${where}: couldn't run`}>{"\u2013"}</span>;
  const vsHold = cell.pnlPct - holdPct;
  const label = `${where}: ${pct(cell.pnlPct)}, ${Math.abs(vsHold).toFixed(1)} points ${vsHold < 0 ? "below" : "above"} holding, ${plural(cell.trades, "trade")}${own ? ". Yours" : ""}`;
  const tone = `wi-cell ${vsHold < 0 ? "lag" : "beat"}${own ? " own" : ""}`;
  if (own) return <span className={tone} title={label} aria-label={label}>{pct(cell.pnlPct)}</span>;
  return (
    <button type="button" className={tone} title={label} aria-label={`${label}. Run it`} onClick={() => onPick(cell.sentence)}>
      {pct(cell.pnlPct)}
    </button>
  );
}
