/** The sentence input: a transparent textarea over a tinted mirror, one tint per clause, with Tab-completed ghost text. */
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, FlaskConical, Sparkles } from "lucide-react";
import type { ParseResult, Span } from "../../../src/core/parse";
import type { Draft } from "../../../src/core/strategy";
import type { ExampleScript } from "../../../src/script/examples";
import { suggest } from "../../../src/parse";
import { int } from "../text";

interface Segment {
  readonly start: number;
  readonly end: number;
  readonly cls: string;
}

/** Which rule an exit span belongs to, so a take profit and a stop get their own tints. */
function exitTone(draft: Draft, span: Span): "tp" | "stop" | "time" {
  const m = /\/exits\/(\d+)/.exec(span.path ?? "");
  const x = m ? draft.exits[Number(m[1])] : undefined;
  if (!x) return "tp";
  if (x.type === "loss_pct" || x.type === "trailing_pct" || x.type === "after_hours") return x.type === "after_hours" ? "time" : "stop";
  if (x.type === "price" || x.type === "market_cap") return x.op === "<=" ? "stop" : "tp";
  return "tp";
}

/** Non-overlapping tinted ranges. Refusals win over spans, spans over unread words. */
export function segments(text: string, parsed: ParseResult): Segment[] {
  const all: Segment[] = [
    ...parsed.refusals.map((r) => ({ start: r.start, end: r.end, cls: "refused" as const })),
    ...parsed.spans.map((s): Segment => ({ start: s.start, end: s.end, cls: s.role === "exit" ? exitTone(parsed.draft, s) : s.role })),
    ...parsed.unread.map((u) => ({ start: u.start, end: u.end, cls: "unread" as const })),
  ];
  all.sort((a, b) => a.start - b.start || (a.cls === "refused" ? -1 : 0) - (b.cls === "refused" ? 1 : 0));
  const out: Segment[] = [];
  let pos = 0;
  for (const s of all) {
    // An empty span marks nothing, and would share its start with the span after it.
    if (s.end <= s.start || s.start < pos) continue;
    out.push(s);
    pos = s.end;
  }
  return out;
}

export function statusText(parsed: ParseResult, canRun: boolean): string {
  if (!parsed.draft.token && parsed.draft.entry === null) return "Name a token and a trigger, like \u201cBuy WIF when it hits $0.12\u201d";
  if (parsed.refusals.length > 0) return "Waiting. I can't read part of this yet.";
  for (const q of parsed.questions) return `${q} Run waits.`;
  if (!canRun) return "Waiting. The rule needs a token and a trigger.";
  const rules = 1 + parsed.draft.exits.length + (parsed.draft.repeat !== null ? 1 : 0) + (parsed.draft.period !== null ? 1 : 0);
  return `Read ${int(rules)} rule${rules === 1 ? "" : "s"} · Enter to run`;
}

interface Props {
  readonly value: string;
  readonly parsed: ParseResult;
  readonly canRun: boolean;
  /** The empty state: larger type, the lede and the example chips around it. */
  readonly hero: boolean;
  readonly examples: readonly string[];
  /** Bundled scripts that run with no key. */
  readonly scriptExamples: readonly ExampleScript[];
  readonly onChange: (text: string) => void;
  readonly onRun: () => void;
  /** Present when a key is set: sends the sentence to Claude whatever the parser read. */
  readonly onWrite: (() => void) | null;
  /** Replaces the status line, for what the parser can't know, such as a token outside the demo or a script route. */
  readonly status?: { readonly text: string; readonly bad: boolean } | null;
  /** The sentence runs as a script, which handles what the parser refused, so it shows untinted. */
  readonly plain: boolean;
  readonly onExample: (text: string) => void;
  readonly onScriptExample: (example: ExampleScript) => void;
}

export function Composer({ value, parsed, canRun, hero, examples, scriptExamples, status, plain, onChange, onRun, onWrite, onExample, onScriptExample }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const caretAtEnd = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [value, hero]);

  const ghost = caretAtEnd.current && !hero && value.trim() !== "" ? (suggest(value)[0] ?? "") : "";
  const segs = plain ? [] : segments(value, parsed);

  const nodes: ReactNode[] = [];
  let pos = 0;
  for (const s of segs) {
    if (s.start > pos) nodes.push(value.slice(pos, s.start));
    nodes.push(<mark key={s.start} className={s.cls}>{value.slice(s.start, s.end)}</mark>);
    pos = s.end;
  }
  nodes.push(value.slice(pos));
  if (ghost) nodes.push(<span key="ghost" className="ghost">{ghost}</span>);
  nodes.push("\n");

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    caretAtEnd.current = el.selectionStart === value.length && el.selectionEnd === value.length;
    if (e.key === "Tab" && ghost) {
      e.preventDefault();
      onChange(value + ghost);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canRun) onRun();
    }
  };

  return (
    <div className={hero ? "hero-block" : undefined}>
      {hero && (
        <p className="lede">
          <b>Type a trading idea.</b> See what it would have done on real Solana prices, after fees and slippage.
        </p>
      )}
      <div className={hero ? "composer hero" : "composer"}>
        <div className="hl" aria-hidden="true">{nodes}</div>
        <textarea
          ref={ref}
          className="input"
          rows={1}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          aria-label="Your trading idea"
          placeholder={examples[0] ?? "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            caretAtEnd.current = e.currentTarget.selectionStart === value.length;
          }}
          onClick={(e) => {
            caretAtEnd.current = e.currentTarget.selectionStart === value.length;
          }}
        />
        <div className="cfoot">
          <span className={(status ? status.bad : parsed.refusals.length > 0) ? "cstatus bad" : "cstatus"} role="status">
            {status?.text ?? statusText(parsed, canRun)}
            {ghost && <span className="tabhint"><kbd>Tab</kbd> to accept</span>}
          </span>
          <span className="cactions">
            {onWrite && (
              <button type="button" className="write" disabled={value.trim() === ""} onClick={onWrite} title="Claude writes this idea as a script, even when the parser reads it">
                <Sparkles size={13} strokeWidth={2.4} />Write with Claude
              </button>
            )}
            <button type="button" className="run" disabled={!canRun} onClick={onRun} aria-label="Run the idea">
              <ArrowRight size={13} strokeWidth={2.6} />Run
            </button>
          </span>
        </div>
      </div>
      {hero && (
        <>
          <div className="chips">
            {examples.slice(0, 4).map((ex) => (
              <button key={ex} type="button" className="chip-ex" onClick={() => onExample(ex)}>{ex}</button>
            ))}
          </div>
          {scriptExamples.length > 0 && (
            <>
              <p className="chips-head">Example scripts. They run with no key.</p>
              <div className="chips script">
                {scriptExamples.map((ex) => (
                  <button key={ex.prompt} type="button" className="chip-ex script" onClick={() => onScriptExample(ex)}>
                    <span className="chip-tag"><FlaskConical size={12} aria-hidden="true" />Example script</span>
                    {ex.prompt}
                  </button>
                ))}
              </div>
            </>
          )}
          <p className="fine">Prices: Data by CoinGecko API.</p>
        </>
      )}
    </div>
  );
}
