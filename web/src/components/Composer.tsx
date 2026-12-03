import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, Leaf } from "lucide-react";
import type { ParseResult, Span } from "../../../src/core/parse";
import type { Draft } from "../../../src/core/strategy";
import { suggest } from "../../../src/parse";
import { int } from "../text";
import { ConnectAgent } from "./ConnectAgent";

interface Segment {
  readonly start: number;
  readonly end: number;
  readonly cls: string;
}

function exitTone(draft: Draft, span: Span): "tp" | "stop" | "time" {
  const m = /^\/exits\/(\d+)/.exec(span.path ?? "");
  const x = m ? draft.exits[Number(m[1])] : undefined;
  if (!x) return "tp";
  if (x.type === "loss_pct" || x.type === "trailing_pct" || x.type === "after_hours") return x.type === "after_hours" ? "time" : "stop";
  if (x.type === "price" || x.type === "market_cap") return x.op === "<=" ? "stop" : "tp";
  return "tp";
}

/** At the same start, a refusal wins over a span and a span over an unread word. */
export function segments(text: string, parsed: ParseResult): Segment[] {
  const all = [
    ...parsed.refusals.map((r) => ({ start: r.start, end: r.end, cls: "refused", rank: 0 })),
    ...parsed.spans.map((s) => ({ start: s.start, end: s.end, cls: s.role === "exit" ? exitTone(parsed.draft, s) : s.role, rank: 1 })),
    ...parsed.unread.map((u) => ({ start: u.start, end: u.end, cls: "unread", rank: 2 })),
  ];
  all.sort((a, b) => a.start - b.start || a.rank - b.rank);
  const out: Segment[] = [];
  let pos = 0;
  for (const s of all) {
    if (s.start < pos) continue;
    out.push(s);
    pos = s.end;
  }
  return out;
}

export function statusText(value: string, parsed: ParseResult, canRun: boolean): string {
  if (value.trim() === "") return "";
  if (parsed.refusals.length > 0) return "Can't read part of this";
  for (const q of parsed.questions) return q;
  if (!canRun) return "Needs a token and a trigger";
  const rules = 1 + parsed.draft.exits.length + parsed.draft.signal_exits.length + (parsed.draft.repeat !== null ? 1 : 0) + (parsed.draft.period !== null ? 1 : 0);
  return `Read ${int(rules)} rule${rules === 1 ? "" : "s"}`;
}

interface Props {
  readonly value: string;
  readonly parsed: ParseResult;
  readonly canRun: boolean;
  readonly hero: boolean;
  readonly placeholder: string;
  readonly onChange: (text: string) => void;
  readonly onRun: () => void;
  /** True when the parser can't fully read the sentence, so an AI agent link sits below the status. */
  readonly askAgent: boolean;
  /** The sentence runs as a script, which handles what the parser refused, so it shows untinted and with no status. */
  readonly plain: boolean;
  readonly sageMode?: boolean;
  readonly onToggleSage?: (origin: { x: number; y: number }) => void;
}

export function Composer({ value, parsed, canRun, askAgent, hero, placeholder, plain, sageMode = false, onToggleSage, onChange, onRun }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const caretAtEnd = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [value, hero]);

  const untinted = plain || sageMode;
  const ghost = !sageMode && caretAtEnd.current && value.trim() !== "" && parsed.refusals.length === 0 ? (suggest(value)[0] ?? "") : "";
  const segs = untinted ? [] : segments(value, parsed);
  const refusalReason = !untinted && parsed.refusals.length > 0 ? parsed.refusals.map((r) => r.reason).join(" ") : null;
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
    <div className={hero ? "composer hero" : "composer"} data-sage={sageMode ? "on" : undefined}>
      <div className="cbox">
        <div className="hl" aria-hidden="true">{nodes}</div>
        <textarea
          ref={ref}
          className="input"
          rows={1}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          aria-label="Your trading idea"
          placeholder={placeholder}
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
          <span className={!untinted && parsed.refusals.length > 0 ? "cstatus bad" : "cstatus"} role="status">
            {sageMode ? "Sage mode · plain language" : plain ? null : statusText(value, parsed, canRun)}
            {ghost && <span className="tabhint"><kbd>Tab</kbd> to accept</span>}
          </span>
          <div className="cfoot-actions">
            {onToggleSage && (
              <button
                type="button"
                className="sage-toggle"
                data-active={sageMode ? "true" : undefined}
                aria-pressed={sageMode}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  onToggleSage({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
                }}
              >
                <Leaf size={13} aria-hidden="true" />
                <span>Sage mode</span>
              </button>
            )}
            <button type="button" className="run" disabled={!canRun} onClick={onRun} aria-label="Run the idea">
              <ArrowRight size={13} strokeWidth={2.6} />Run
            </button>
          </div>
        </div>
      </div>
      {!sageMode && askAgent && (
        <div className={refusalReason ? "cagent bad" : "cagent"} role={refusalReason ? "alert" : undefined}>
          <span>{refusalReason ?? "An AI agent can write this as a program."}</span>
          <ConnectAgent label="Ask your AI agent" inline />
        </div>
      )}
    </div>
  );
}
