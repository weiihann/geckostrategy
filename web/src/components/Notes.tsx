/** The run's caveats and how its fills were priced, in one disclosure under the result. */
import type { RunResult } from "../../../src/core/result";

/** One line per way the run's fills were timed and priced, however many fills share it. */
function fillLines(r: RunResult): string[] {
  const lines = new Set<string>();
  for (const tr of r.trades) {
    for (const f of [...tr.buys, ...tr.sells]) {
      lines.add(`Fills timed with ${f.timing} candles.`);
      if (f.reason === "signal") lines.add("A script's market order fills at the next bar's open.");
      lines.add(f.impact.method === "pool_trades" ? "Impact priced from the pool's own trades." : "Impact estimated from pool liquidity.");
    }
  }
  return [...lines];
}

export function Notes({ result }: { result: RunResult }) {
  const fills = fillLines(result);
  const count = result.notes.length + fills.length;
  if (count === 0) return null;
  const warn = result.notes.some((n) => n.level === "warn");
  return (
    <details className="rnotes">
      <summary className={warn ? "warn" : undefined}>Notes · {count}</summary>
      <ul className="enotes">
        {result.notes.map((n) => (<li key={n.code} className={n.level === "warn" ? "warn" : undefined}>{n.text}</li>))}
        {fills.map((line) => (<li key={line}>{line}</li>))}
      </ul>
    </details>
  );
}
