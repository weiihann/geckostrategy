/** "What happened": the run as a timeline of plain sentences, every one of them taken from the RunResult. */
import { useMemo, type ReactNode } from "react";
import type { Fill, FillReason, RunResult } from "../../../src/core/result";
import { compactUsd, pct, priceText } from "../../../src/core/format";
import { valueAt } from "../chart";
import { runFacts } from "../runFacts";
import { dayShort, dayYear, dollars, int, signedUsd, stamp, usd } from "../text";
import { Credit } from "./Credit";

interface Event {
  readonly key: string;
  readonly ts: number;
  readonly kind: "start" | "buy" | "sell" | "stop" | "low" | "skip" | "held" | "note" | "end";
  readonly when: string;
  readonly text: ReactNode;
  readonly costs?: ReactNode;
  readonly how?: ReactNode;
}

/** Events at the same moment: what happened, then what is still held, the notes, and the period end last. */
const TIE_ORDER: Record<Event["kind"], number> = { start: 0, buy: 0, sell: 0, stop: 0, low: 0, skip: 0, held: 1, note: 2, end: 3 };

const REASON: Record<FillReason, string> = {
  entry: "Entry", schedule: "Scheduled buy", take_profit: "Take profit", stop: "Stop", trailing_stop: "Trailing stop", time: "Time exit", period_end: "Marked at the end",
  signal: "Market order",
};

/** How a fill was timed. The fill's own text already names a script order's tag, such as "(rsi under 30)". */
function timing(f: Fill): string {
  const signal = f.reason === "signal" ? " · A market order from the script fills at the open of the next hour" : "";
  return `Timed with ${f.timing} candles${signal}${f.gap ? " · The price gapped through the level, so the fill took the candle's open" : ""}`;
}

function entryWaiting(r: RunResult): string {
  if (r.plan.kind === "script") return " The script checks every closed hour.";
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

function impactHow(r: RunResult, f: { readonly impact: { readonly method: "pool_trades"; readonly trades: number } | { readonly method: "liquidity"; readonly liquidityUsd: number } }): string {
  return f.impact.method === "pool_trades" ? `Impact priced from ${int(f.impact.trades)} pool trades` : `Impact from ${compactUsd(f.impact.liquidityUsd)} of pool liquidity`;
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
        how: <>{impactHow(r, f)} · {timing(f)}. <Credit kind="data" /></>,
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
        how: <>{impactHow(r, f)} · {timing(f)}{f.ambiguous && " · The take profit and the stop both sat inside this candle. The stop won"}. <Credit kind="data" /></>,
      });
    }
  }
  if (facts.drawdown && r.trades.length > 0) {
    const d = facts.drawdown;
    const p = valueAt(facts.candles.ts, facts.candles.close, d.ts);
    out.push({ key: "low", ts: d.ts, kind: "low", when: dayShort(d.ts), text: <>The lowest point on paper, <b className="loss">{pct(d.pct)}</b> from the run's peak. {sym} at {dollars(p)}.</> });
  }
  for (const s of r.skips) out.push({ key: `k${s.ts}`, ts: s.ts, kind: "skip", when: stamp(s.ts), text: <>Skipped a {s.side}. {s.text}</> });
  // A position still held is valued at what selling all of it at the last close would return, after fee and impact.
  for (const tr of r.trades.filter((t) => t.open)) {
    const tokens = tr.buys.reduce((a, f) => a + f.tokens, 0) - tr.sells.reduce((a, f) => a + f.tokens, 0);
    const worth = tr.valueUsd - tr.sells.reduce((a, f) => a + f.usd - f.feeUsd, 0);
    out.push({
      key: `h${tr.n}`, ts: r.period.to, kind: "held", when: "Still held at the end",
      text: worth > 0
        ? <>Still holding {int(tokens)} {sym}. Selling all of it at the last close would return <b>{usd(worth)}</b> after fee and impact, so that is what it counts for.</>
        : <>Still holding {int(tokens)} {sym}, but the pool had no depth left to sell into, so it counts for <b className="loss">$0</b>.</>,
      costs: <span className={`cost res ${tr.pnlUsd < 0 ? "neg" : ""}`}>{signedUsd(tr.pnlUsd)} ({pct(tr.pnlPct)})</span>,
    });
  }
  if (r.notes.length > 0) {
    out.push({
      key: "notes", ts: r.period.to, kind: "note", when: "Read before trusting this",
      text: <ul className="enotes">{r.notes.map((n) => (<li key={n.code} className={n.level === "warn" ? "warn" : undefined}>{n.text}</li>))}</ul>,
    });
  }
  out.push({
    key: "end", ts: r.period.to, kind: "end", when: dayYear(r.period.to),
    text: <>Period ends at {last ? dollars(last[4]) : ""}. Holding {sym} all {facts.days} days: <b className={r.metrics.holdPct < 0 ? "loss" : "gain"}>{pct(r.metrics.holdPct)}</b>.</>,
  });
  return out.sort((a, b) => a.ts - b.ts || TIE_ORDER[a.kind] - TIE_ORDER[b.kind]);
}

interface Props {
  readonly result: RunResult;
  readonly t: number;
}

export function EventTimeline({ result, t }: Props) {
  const list = useMemo(() => events(result), [result]);
  const cut = result.period.from + t * (result.period.to - result.period.from);
  return (
    <div className="tl">
      <div className="thead"><span>What happened</span><Credit kind="computed" /></div>
      <ol className="events">
        {list.map((e) => (
          <li key={e.key} className="event" data-kind={e.kind} data-landed={e.ts <= cut ? "" : undefined}>
            <div className="when">{e.when}</div>
            <div className="etext">{e.text}</div>
            {e.costs && <div className="costs">{e.costs}</div>}
            {e.how && <div className="how">{e.how}</div>}
          </li>
        ))}
      </ol>
    </div>
  );
}
