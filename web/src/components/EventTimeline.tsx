import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { Fill, FillReason, RunResult } from "../../../src/core/result";
import { compactUsd, pct, priceText } from "../../../src/core/format";
import { valueAt } from "../chart";
import { runFacts } from "../runFacts";
import { dayShort, dayYear, dollars, int, signedUsd, stamp, usd } from "../text";

interface Event {
  readonly key: string;
  readonly ts: number;
  readonly kind: "start" | "buy" | "sell" | "stop" | "low" | "skip" | "held" | "end";
  readonly when: string;
  readonly text: ReactNode;
  readonly costs?: ReactNode;
  readonly pricing?: string;
  readonly candleNote?: string | undefined;
}

/** Events at the same moment: what happened, then what is still held, and the period end last. */
const TIE_ORDER: Record<Event["kind"], number> = { start: 0, buy: 0, sell: 0, stop: 0, low: 0, skip: 0, held: 1, end: 2 };

const REASON: Record<FillReason, string> = {
  entry: "Entry", schedule: "Scheduled buy", take_profit: "Take profit", stop: "Stop", trailing_stop: "Trailing stop", time: "Time exit", period_end: "Marked at the end",
  signal: "Market order", copy: "Copied the wallet",
};

/** The fill's own text already names a script order's tag. */
function pricingOf(f: Fill): string {
  const impact = f.impact.method === "pool_trades" ? `Impact priced from ${int(f.impact.trades)} pool trades` : `Impact from ${compactUsd(f.impact.liquidityUsd)} of pool liquidity`;
  const moved = Math.abs(f.avgPrice - f.marketPrice) > 1e-12 ? ` Market price ${dollars(f.marketPrice)} before impact.` : "";
  return `${impact}.${moved} Timed with ${f.timing} candles.${f.reason === "signal" ? " A script's market order fills at the next bar's open." : f.reason === "copy" ? ` A copy fills at the next ${f.timing}'s open.` : ""}`;
}

function candleNoteOf(f: Fill): string | undefined {
  const parts = [f.gap && "The price gapped through the level, so the fill took the candle's open.", f.ambiguous && "The take profit and the stop both sat inside this candle. The stop won."].filter((p) => p !== false);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function entryWaiting(r: RunResult): string {
  if (r.plan.kind === "script") return "";
  if (r.plan.kind === "copy") return " Waiting for the wallet's next buy.";
  const e = r.plan.strategy.entry;
  switch (e.type) {
    case "price": return e.op === "<=" ? ` Waiting for the price to drop to $${priceText(e.usd)}.` : e.op === ">=" ? ` Waiting for the price to rise to $${priceText(e.usd)}.` : ` Waiting for a touch of $${priceText(e.usd)}.`;
    case "market_cap": return ` Waiting for a ${compactUsd(e.usd)} market cap.`;
    case "drop_from_high": return ` Waiting for a ${e.pct}% drop from its ${e.lookback_hours}-hour high.`;
    case "rise_within": return ` Waiting for a ${e.pct}% rise within ${e.within_hours} hours.`;
    case "at_start": return " Buying at the start.";
    case "schedule": return ` Buying every ${e.every_hours} hours.`;
  }
}

function events(r: RunResult): Event[] {
  const facts = runFacts(r);
  const sym = r.token.symbol;
  const first = r.candles[0];
  const last = r.candles[r.candles.length - 1];
  const out: Event[] = [];
  out.push({
    key: "start", ts: r.period.from, kind: "start", when: dayYear(r.period.from),
    text: <>Period starts. {first && <> {sym} at {dollars(first[1])}.</>}{entryWaiting(r)}</>,
  });
  for (const tr of r.trades) {
    for (const f of tr.buys) {
      out.push({
        key: `b${f.ts}-${f.marketPrice}`, ts: f.ts, kind: "buy", when: stamp(f.ts),
        text: <>{f.text}. <b>Bought {int(f.tokens)} {sym} at {dollars(f.avgPrice)}.</b></>,
        costs: <><span className="cost">Fee {usd(f.feeUsd)}</span><span className="cost">Impact {usd(f.impactUsd)}</span></>,
        pricing: pricingOf(f), candleNote: candleNoteOf(f),
      });
    }
    for (const f of tr.sells) {
      const closing = tr.sells[tr.sells.length - 1] === f && !tr.open;
      const stop = f.reason === "stop" || f.reason === "trailing_stop";
      out.push({
        key: `s${f.ts}-${f.marketPrice}`, ts: f.ts, kind: stop ? "stop" : "sell", when: stamp(f.ts),
        text: <>{f.text}. <b>Sold {int(f.tokens)} {sym} at {dollars(f.avgPrice)}. {REASON[f.reason]}.</b></>,
        costs: (
          <>
            <span className="cost">Fee {usd(f.feeUsd)}</span><span className="cost">Impact {usd(f.impactUsd)}</span>
            <span className="cost">Received {usd(f.usd - f.feeUsd)}</span>
            {closing && <span className={`cost res ${tr.pnlUsd < 0 ? "neg" : ""}`}>{signedUsd(tr.pnlUsd)} ({pct(tr.pnlPct)})</span>}
          </>
        ),
        pricing: pricingOf(f), candleNote: candleNoteOf(f),
      });
    }
  }
  if (facts.drawdown && r.trades.length > 0) {
    const d = facts.drawdown;
    const p = valueAt(facts.candles.ts, facts.candles.close, d.ts);
    out.push({ key: "low", ts: d.ts, kind: "low", when: dayShort(d.ts), text: <>Lowest point, <b className="loss">{pct(d.pct)}</b> from the peak. {sym} at {dollars(p)}.</> });
  }
  for (const s of r.skips) out.push({ key: `k${s.ts}`, ts: s.ts, kind: "skip", when: stamp(s.ts), text: <>Skipped a {s.side}. {s.text}</> });
  // A position still held is valued at what selling all of it at the last close would return, after fee and impact.
  for (const tr of r.trades.filter((t) => t.open)) {
    const tokens = tr.buys.reduce((a, f) => a + f.tokens, 0) - tr.sells.reduce((a, f) => a + f.tokens, 0);
    const worth = tr.valueUsd - tr.sells.reduce((a, f) => a + f.usd - f.feeUsd, 0);
    out.push({
      key: `h${tr.n}`, ts: r.period.to, kind: "held", when: "Still held at the end",
      text: worth > 0
        ? <>Still holding {int(tokens)} {sym}, worth <b>{usd(worth)}</b> after fee and impact at the last close.</>
        : <>Still holding {int(tokens)} {sym}. The pool had no depth left, so it counts for <b className="loss">$0</b>.</>,
      costs: <span className={`cost res ${tr.pnlUsd < 0 ? "neg" : ""}`}>{signedUsd(tr.pnlUsd)} ({pct(tr.pnlPct)})</span>,
    });
  }
  out.push({
    key: "end", ts: r.period.to, kind: "end", when: dayYear(r.period.to),
    text: <>Period ends. {sym} at {last ? dollars(last[4]) : ""}.</>,
  });
  return out.sort((a, b) => a.ts - b.ts || TIE_ORDER[a.kind] - TIE_ORDER[b.kind]);
}

interface Props {
  readonly result: RunResult;
  readonly t: number;
}

export function EventTimeline({ result, t }: Props) {
  const list = useMemo(() => events(result), [result]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const cut = result.period.from + t * (result.period.to - result.period.from);
  const togglePricing = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  return (
    <div className="tl">
      <div className="thead">What happened</div>
      <ol className="events">
        {list.map((e) => {
          const rowId = `${result.id}:${e.key}`;
          const isOpen = expanded.has(rowId);
          const detailId = `pricing-${e.key}`;
          return (
            <li key={e.key} className="event" data-kind={e.kind} data-landed={e.ts <= cut ? "" : undefined}>
              <div className="when">{e.when}</div>
              <div className="etext">{e.text}</div>
              {e.costs && (
                e.pricing !== undefined ? (
                  <>
                    <button
                      type="button"
                      className="costs costs-toggle"
                      aria-expanded={isOpen}
                      aria-controls={detailId}
                      onClick={() => togglePricing(rowId)}
                    >
                      {e.costs}
                      <span className="cost-more">
                        Pricing
                        <ChevronDown size={13} aria-hidden="true" />
                      </span>
                    </button>
                    {isOpen && <div id={detailId} className="pricing-row">{e.pricing}</div>}
                  </>
                ) : (
                  <div className="costs">{e.costs}</div>
                )
              )}
              {e.candleNote && <div className="how">{e.candleNote}</div>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
