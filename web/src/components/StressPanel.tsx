/** The stress test: the same rule on recently launched PumpSwap tokens at a chosen size, as a funnel and a waffle. */
import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import type { StressResult, StressRow, StressSummary } from "../../../src/core/result";
import type { Size } from "../../../src/core/strategy";
import type { StressState } from "../useLab";
import { pct } from "../../../src/core/format";
import { sizeText } from "../jupiter/plan";
import { dayShort, dayYear, duration, int, plural, share, stamp } from "../text";
import { ProgressSteps } from "./ProgressSteps";
import { Credit } from "./Credit";

type Cat = "tp" | "other" | "open" | "stop" | "stopped" | "skip";

function cat(r: StressRow): Cat {
  if (r.kind === "skipped") return "skip";
  if (r.kind === "stopped") return "stopped";
  if (r.exit === "take_profit") return "tp";
  if (r.exit === "stop" || r.exit === "trailing_stop") return "stop";
  if (r.exit === "open") return "open";
  return "other";
}

/** Waffle order, so the cells read as blocks of colour like a stacked bar. */
const CATS: readonly { readonly cat: Cat; readonly label: string }[] = [
  { cat: "tp", label: "took profit" },
  { cat: "other", label: "left another way" },
  { cat: "open", label: "still held, valued at a full sale now" },
  { cat: "stop", label: "hit the stop" },
  { cat: "stopped", label: "stopped trading before the buy" },
  { cat: "skip", label: "couldn't fill" },
];
const rank = (r: StressRow) => CATS.findIndex((c) => c.cat === cat(r));

/** The trader's own size first, then two smaller ones fresh launches can more often take. */
function sizeChoices(own: Size): Size[] {
  const all: Size[] = [own, { amount: 250, currency: "USD" }, { amount: 100, currency: "USD" }];
  return all.filter((s, i) => all.findIndex((t) => t.amount === s.amount && t.currency === s.currency) === i);
}

/**
 * "56 of 80 made money, median +25.0%." for one entry's summary, then how many launches had stopped trading before it
 * could buy, when any had. The second of a pair drops the verb: "12 of 25, median −11.6%."
 */
function entryLine(s: StressSummary, verb: boolean, stoppedWhen: string): string {
  const made = s.profitable === 0 ? "none made money" : `${int(s.profitable)} of ${int(s.tested)}${verb ? " made money" : ""}`;
  const stopped = s.stopped > 0 ? ` ${int(s.stopped)} had stopped trading ${stoppedWhen}.` : "";
  return `${made}${s.medianPct === null ? "" : `, median ${pct(s.medianPct)}`}.${stopped}`;
}

/** "At $100, 40 of 120 launches had stopped trading before the buy and 34 couldn't take the order." */
function fillLine(size: string, pools: number, s: StressSummary): string {
  if (s.stopped > 0 && s.skipped > 0) return `At ${size}, ${int(s.stopped)} of ${int(pools)} launches had stopped trading before the buy and ${int(s.skipped)} couldn't take the order.`;
  if (s.stopped > 0) return `At ${size}, ${int(s.stopped)} of ${int(pools)} launches had stopped trading before the buy.`;
  if (s.skipped > 0) return `At ${size}, ${int(s.skipped)} of ${int(pools)} launches couldn't take the order.`;
  return `At ${size}, every one of the ${int(pools)} launches could take the order.`;
}

function Done({ r }: { r: StressResult }) {
  const u = r.universe;
  const span = u.to - u.from;
  const edge = (ts: number) => (span < 2 * 86_400_000 ? stamp(ts) : dayShort(ts));
  const rows = [...r.rows].sort((a, b) => rank(a) - rank(b) || (a.kind === "tested" && b.kind === "tested" ? b.pnlPct - a.pnlPct : 0));
  const counts = CATS.map((c) => ({ ...c, n: rows.filter((row) => cat(row) === c.cat).length })).filter((c) => c.n > 0);
  // Skips can now differ (a drained pool against one merely too thin), so one reason is shown only when it covers them all.
  const skipTexts = new Set(r.rows.flatMap((row) => (row.kind === "skipped" ? [row.text] : [])));
  const skipReason = skipTexts.size === 1 ? [...skipTexts][0] : undefined;
  const size = sizeText(r.strategy.size);
  // A position worth nothing at the end is a pool drained under it; the headline leads with that when it is the norm.
  const wipedOut = r.rows.filter((row) => row.kind === "tested" && row.pnlPct <= -99.5).length;
  const typicalLostAll = r.summary.medianPct !== null && r.summary.medianPct <= -99.5;
  const fills = fillLine(size, u.pools, r.summary);
  return (
    <>
      <div className="head">
        <h2>
          {typicalLostAll
            ? `Most of these launches were drained. Held through it, the typical one lost everything: ${int(wipedOut)} of the ${int(r.summary.tested)} it could fill went to zero.`
            : `${fills} ${int(u.dead)} had no trade in the last ${plural(u.deadAfterHours, "hour")} of data.`}
        </h2>
        <p className="sub">
          {typicalLostAll && `${fills} `}
          {r.summary.tested === 0
            ? "None could be tested at this size. Try a smaller one."
            : r.summary.profitable === 0
              ? `Of the ${int(r.summary.tested)} it could fill, none made money.`
              : `Of the ${int(r.summary.tested)} it could fill, ${int(r.summary.profitable)} made money, ${share(r.summary.profitable, r.summary.tested)}.`}
        </p>
        {r.lateEntry !== undefined && (
          <p className="entries">
            {r.lateEntry.entryText}: {entryLine(r.summary, true, "before the buy")} {r.lateEntry.text}: {entryLine(r.lateEntry.summary, false, "by then")}
          </p>
        )}
        <p>One token flatters a rule, because people test tokens they know survived. Here is the same rule on {u.selection === undefined ? "every PumpSwap token" : "PumpSwap tokens"} launched {edge(u.from)} to {edge(u.to)}, dead ones included.{u.selection !== undefined && ` ${u.selection}`}</p>
      </div>
      <div className="funnel">
        <div className="f"><div className="n">{int(u.pools)}</div><div className="l">{u.selection === undefined ? `tokens launched in those ${duration(span)}` : "tokens in the sample"}</div></div>
        <div className="f"><div className="n">{int(u.dead)}</div><div className="l">dead already, with no trade in the last {plural(u.deadAfterHours, "hour")} of data</div></div>
        {r.summary.stopped > 0 && <div className="f"><div className="n">{int(r.summary.stopped)}</div><div className="l">stopped trading before the buy</div></div>}
        <div className="f"><div className="n">{int(r.summary.skipped)}</div><div className="l">couldn't fill at {size}{skipReason === undefined ? "" : `. ${skipReason}`}</div></div>
        <div className="f"><div className="n">{int(r.summary.tested)}</div><div className="l">tested with your rule</div></div>
      </div>
      <div className="waffle" role="img" aria-label={`${plural(rows.length, "token")}: ${counts.map((c) => `${c.n} ${c.label}`).join(", ")}`}>
        {rows.map((row) => (<i key={row.pool} className={cat(row)} title={row.kind === "tested" ? `${row.symbol}: ${pct(row.pnlPct)}` : `${row.symbol}: ${row.text}`} />))}
      </div>
      <div className="legend">
        {counts.map((c) => (<span key={c.cat}><i className={c.cat} /><b>{int(c.n)}</b> {c.label}</span>))}
        {r.summary.medianPct !== null && (
          <span>Median {pct(r.summary.medianPct)}{r.summary.p10Pct !== null && r.summary.p90Pct !== null && ` · 10th percentile ${pct(r.summary.p10Pct)} · 90th ${pct(r.summary.p90Pct)}`}</span>
        )}
      </div>
      {r.conversion.length > 0 && <p className="fine">Your rule as rerun: {r.conversion.join(" ")} <Credit kind="computed" /></p>}
      {r.notes !== undefined && r.notes.length > 0 && (
        <ul className="enotes stress-notes">
          {r.notes.map((n) => (<li key={n.code} className={n.level === "warn" ? "warn" : undefined}>{n.text}</li>))}
        </ul>
      )}
      <p className="fine dim">Universe {dayYear(u.from)} to {dayYear(u.to)}, {u.source === "recorder" ? "recorded by GeckoStrategy's hourly recorder" : "from Jupiter's megafilter"}.{r.credits > 0 ? ` ${int(r.credits)} CoinGecko credits.` : ""} <Credit kind="data" /> <Credit kind="computed" /></p>
    </>
  );
}

interface Props {
  readonly stress: StressState;
  /** The size the trader's rule buys with, offered first. */
  readonly ownSize: Size | null;
  readonly onSize: (size: Size) => void;
  readonly onClose: () => void;
}

export function StressPanel({ stress, ownSize, onSize, onClose }: Props) {
  const ref = useRef<HTMLElement>(null);
  const open = stress.status !== "closed";
  useEffect(() => { if (open) ref.current?.scrollIntoView({ block: "start", behavior: "smooth" }); }, [open]);
  if (stress.status === "closed") return null;
  const chosen = stress.size;
  return (
    <section className="stress" aria-label="Stress test" ref={ref}>
      <button type="button" className="iconbtn close" onClick={onClose} aria-label="Close stress test"><X size={15} /></button>
      {ownSize && (
        <div className="sizes" role="group" aria-label="Size per buy">
          <span className="fine">Size per buy</span>
          {sizeChoices(ownSize).map((s) => {
            const on = s.amount === chosen.amount && s.currency === chosen.currency;
            return (
              <button key={`${s.amount}${s.currency}`} type="button" className="size-chip" aria-pressed={on} disabled={stress.status === "running"} onClick={() => { if (!on) onSize(s); }}>
                {sizeText(s)}
              </button>
            );
          })}
        </div>
      )}
      {stress.status === "running" && (
        <>
          <div className="head"><h2>Stress testing recent launches at {sizeText(chosen)}</h2><p>The same rule, rerun on PumpSwap tokens launched recently, dead ones included.</p></div>
          <ProgressSteps title="Stress test" steps={stress.steps} />
          <div className="waffle skeleton" aria-hidden="true">{Array.from({ length: 96 }, (_, i) => <i key={i} />)}</div>
        </>
      )}
      {stress.status === "done" && <Done r={stress.result} />}
      {stress.status === "error" && (
        <div className="head"><h2>Couldn't stress this rule</h2><p>{stress.message}</p></div>
      )}
    </section>
  );
}
