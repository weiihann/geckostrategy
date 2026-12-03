import type { RunResult } from "../../../src/core/result";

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
  const infoNotes = result.notes.filter((n) => n.level !== "warn");
  const fills = fillLines(result);
  const count = infoNotes.length + fills.length;
  if (count === 0) return null;
  return (
    <details className="rnotes">
      <summary>Notes · {count}</summary>
      <ul className="enotes">
        {infoNotes.map((n) => (<li key={n.code}>{n.text}</li>))}
        {fills.map((line) => (<li key={line}>{line}</li>))}
      </ul>
    </details>
  );
}
