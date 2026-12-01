import { useState } from "react";
import type { Fill } from "../../src/core/types";
import { amount, pct, price, shortId, tokenLabel, utc, utcLong } from "./format";
import { Delta, Figures, TierBadge } from "./ui";

/** How far the fill sits from mid, as a cost: over mid for a buy, under mid for a sell. */
function versusMid(fill: Fill): string {
  if (fill.mid_sol === 0) return "No mid";
  const gap = ((fill.price_sol - fill.mid_sol) / fill.mid_sol) * 100;
  return fill.side === "buy" ? `${pct(gap, 2)} over mid` : `${pct(-gap, 2)} under mid`;
}

function FillDetail({ fill }: { fill: Fill | null }) {
  if (fill === null) return <p className="hint">Select a fill to see how the pool priced it.</p>;
  const costs = fill.fee_sol + fill.impact_sol;
  return (
    <>
      <div className="detail-head">
        <h3>
          {fill.side === "buy" ? "Buy" : "Sell"} {tokenLabel(fill.token)}
        </h3>
        <TierBadge tier={fill.tier} />
      </div>
      <Figures
        items={[
          { label: "Time", value: utcLong(fill.ts) },
          { label: "Mid price", value: `${price(fill.mid_sol)} SOL` },
          { label: "Fill price", value: `${price(fill.price_sol)} SOL` },
          { label: "Against mid", value: versusMid(fill) },
          { label: "Size", value: `${amount(fill.size_sol)} SOL` },
          { label: "Fee", value: `${amount(fill.fee_sol)} SOL` },
          { label: "Impact", value: `${amount(fill.impact_sol)} SOL` },
          { label: "Costs", value: `${amount(costs)} SOL${fill.size_sol === 0 ? "" : `, ${pct((costs / fill.size_sol) * 100, 2)} of the order`}` },
          { label: "Depth priced against", value: `${amount(fill.depth_sol, 2)} SOL` },
          { label: "Fitted fee", value: fill.fitted_fee_bps === null ? "Not fitted" : `${Math.round(fill.fitted_fee_bps)} bps` },
          { label: "Refused", value: fill.rejected ?? "No" },
          { label: "Pool", value: <span className="mono wrap">{fill.pool}</span> },
          { label: "Fill", value: fill.id },
        ]}
      />
      {fill.rejected !== null && <p className="note">The pool refused this order ({fill.rejected}). The position is marked at the price the refusal implies.</p>}
    </>
  );
}

export function Fills({ fills }: { fills: Fill[] }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = fills.find((fill) => fill.id === selectedId) ?? null;
  const byTime = [...fills].sort((a, b) => a.ts - b.ts);
  const select = (id: string) => setSelectedId((current) => (current === id ? null : id));

  return (
    <div className="fills">
      <table className="table">
        <thead>
          <tr>
            <th>Pool</th>
            <th className="l">Side</th>
            <th>Time</th>
            <th>Mid</th>
            <th>Fill</th>
            <th>Fee</th>
            <th>Impact</th>
            <th>Priced</th>
          </tr>
        </thead>
        <tbody>
          {byTime.map((fill) => (
            <tr key={fill.id} data-selected={fill.id === selectedId}>
              <td>
                <button type="button" className="row-select" aria-pressed={fill.id === selectedId} onClick={() => select(fill.id)}>
                  <span className="token">{tokenLabel(fill.token)}</span> <span className="mono dim">{shortId(fill.pool)}</span>
                </button>
              </td>
              <td className="l">{fill.side === "buy" ? "Buy" : "Sell"}</td>
              <td>{utc(fill.ts)}</td>
              <td>{price(fill.mid_sol)}</td>
              <td>{price(fill.price_sol)}</td>
              <td>{amount(fill.fee_sol)}</td>
              <td>{amount(fill.impact_sol)}</td>
              <td>
                <TierBadge tier={fill.tier} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <aside className="detail" aria-live="polite" aria-label="Fill detail">
        <FillDetail fill={selected} />
      </aside>
    </div>
  );
}
