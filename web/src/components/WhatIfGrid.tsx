import { useEffect, useState } from "react";
import type { WhatIf, WhatIfCell } from "../../../src/core/api";
import type { RunResult } from "../../../src/core/result";
import { pct } from "../../../src/core/format";
import { axisValue, holdoutLine, standout } from "../../../src/whatif/grid";
import type { DataSource } from "../data/source";
import { plural } from "../text";

export type WhatIfTone = "gain" | "loss" | "flat";

export interface WhatIfCellStyle {
  /** Green only when the cell made money, red when it lost, neutral at 0%. */
  readonly tone: WhatIfTone;
  /** Small corner marker when the cell beat buy-and-hold. */
  readonly beatsHold: boolean;
}

const ZERO_EPS = 1e-9;

export function classifyWhatIfCell(pnlPct: number, holdPct: number): WhatIfCellStyle {
  const tone: WhatIfTone = pnlPct > ZERO_EPS ? "gain" : pnlPct < -ZERO_EPS ? "loss" : "flat";
  const beatsHold = pnlPct - holdPct > ZERO_EPS;
  return { tone, beatsHold };
}

type State = { readonly status: "loading" } | { readonly status: "ready"; readonly grid: WhatIf | null } | { readonly status: "error"; readonly message: string };

/** The empty grid the cells fill, so the result below never jumps. */
const PLACEHOLDER = Array.from({ length: 5 }, (_, r) => r);

interface Props {
  readonly source: DataSource;
  readonly result: RunResult;
  readonly sentence: string;
  readonly onPick: (sentence: string) => void;
}

export function WhatIfGrid({ source, result, sentence, onPick }: Props) {
  const [state, setState] = useState<State>({ status: "loading" });
  useEffect(() => {
    // A copy has no sentence and no settings, so there is no grid to ask for.
    if (result.plan.kind === "copy") {
      setState({ status: "ready", grid: null });
      return;
    }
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

  if (state.status === "ready" && state.grid === null) {
    const note = result.plan.kind === "copy"
      ? "A copy follows the wallet's swaps, so it has no settings to vary."
      : result.plan.kind === "script" && result.plan.script.template === undefined
        ? "This program has no adjustable rule pair to vary in a grid."
        : "Add two numeric levels, like a buy and a stop, to test nearby values.";
    return (
      <section className="whatif" aria-busy="false">
        <p className="fine">{note}</p>
      </section>
    );
  }
  const grid = state.status === "ready" ? state.grid : null;
  const notRunFrom = grid?.timedOutFrom ?? null;
  const symbol = result.token.symbol;
  const holdout = grid === null ? null : holdoutLine(grid);
  const say = grid === null ? null : standout(grid);

  return (
    <section className="whatif" aria-busy={state.status === "loading"}>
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
                        const index = r * grid.cols.values.length + c;
                        const cell = grid.cells[index] ?? null;
                        const own = r === grid.rows.own && c === grid.cols.own;
                        const where = `${grid.rows.label} ${axisValue(grid.rows, rv)}, ${grid.cols.label} ${axisValue(grid.cols, cv)}`;
                        return <td key={cv}><Cell cell={cell} own={own} notRun={notRunFrom !== null && index >= notRunFrom} holdPct={grid.holdPct} where={where} onPick={onPick} /></td>;
                      })}
                    </tr>
                  ))}
            </tbody>
          </table>
          {grid !== null && notRunFrom !== null && (
            <p className="fine">
              {notRunFrom === grid.cells.length
                ? "The program ran too long to finish this grid, so the 60/40 check did not run."
                : `The program ran too long to finish this grid. ${plural(grid.cells.length - notRunFrom, "cell")} ${grid.cells.length - notRunFrom === 1 ? "was" : "were"} not run.`}
            </p>
          )}
          <p className="fine wi-legend">
            {grid === null ? "\u00a0" : (
              <>
                Green made money, red lost.{" "}
                <span className="wi-key"><span className="wi-beat sample" aria-hidden="true" />Beat holding {symbol} ({pct(grid.holdPct)})</span>.
                {" "}Yours is outlined.
              </>
            )}
          </p>
          {holdout !== null && <p className="wi-holdout">{holdout}</p>}
          {say !== null && <p className="wi-say">{say}</p>}
          {grid?.approx && <p className="fine">{grid.approx}</p>}
        </>
      )}
    </section>
  );
}

function Cell({ cell, own, notRun, holdPct, where, onPick }: { cell: WhatIfCell | null; own: boolean; notRun: boolean; holdPct: number; where: string; onPick: (sentence: string) => void }) {
  // A cell the program never reached reads differently from one it failed in.
  if (cell === null) {
    return notRun
      ? <span className="wi-cell none" title={`${where}, not run: the program ran out of time`}>Not run</span>
      : <span className="wi-cell none" title={`${where}, could not run`}>{"\u2013"}</span>;
  }
  const { tone, beatsHold } = classifyWhatIfCell(cell.pnlPct, holdPct);
  const vsHold = cell.pnlPct - holdPct;
  const label = `${where}, ${pct(cell.pnlPct)}, ${Math.abs(vsHold).toFixed(1)} points ${vsHold < 0 ? "below" : "above"} holding, ${plural(cell.trades, "trade")}${own ? ". Yours" : ""}`;
  const cls = `wi-cell ${tone}${own ? " own" : ""}`;
  const content = (
    <>
      {pct(cell.pnlPct)}
      {beatsHold && <span className="wi-beat" aria-hidden="true" />}
    </>
  );
  if (own) return <span className={cls} title={label} aria-label={label}>{content}</span>;
  return (
    <button type="button" className={cls} title={label} aria-label={`${label}. Run it`} onClick={() => onPick(cell.sentence)}>
      {content}
    </button>
  );
}
