import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, Leaf } from "lucide-react";
import type { ParseResult, Span } from "../../../src/core/parse";
import { shortId } from "../../../src/core/format";
import type { Draft } from "../../../src/core/strategy";
import { parseCopy, suggest } from "../../../src/parse";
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

/** At the same start, a refusal wins over a span and a span over an unread word. A Copy line is a command, not a rule, so it carries no marks. */
export function segments(text: string, parsed: ParseResult): Segment[] {
  if (parseCopy(text) !== null) return [];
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

/** The line under the box. A Copy line says where Enter takes it instead of the rule reader's complaint. */
export function statusText(value: string, parsed: ParseResult, canRun: boolean): string {
  if (value.trim() === "") return "";
  const copy = parseCopy(value);
  if (copy !== null) return `Opens Copy a wallet for ${shortId(copy)}`;
  if (parsed.refusals.length > 0) return "Can't read part of this";
  for (const q of parsed.questions) return q;
  if (!canRun) return "Needs a token and a trigger";
  const rules = 1 + parsed.draft.exits.length + parsed.draft.signal_exits.length + (parsed.draft.repeat !== null ? 1 : 0) + (parsed.draft.period !== null ? 1 : 0);
  return `Read ${int(rules)} rule${rules === 1 ? "" : "s"}`;
}

/** Focus and edit state for the composer: ghost text only shows while actively typing at the end. */
export interface ComposerFocus {
  readonly focused: boolean;
  readonly dirty: boolean;
  readonly caretAtEnd: boolean;
}

export function shouldShowGhost(
  focus: ComposerFocus,
  opts: { readonly value: string; readonly sageMode: boolean; readonly settled: boolean; readonly hasRefusals: boolean; readonly isCopy?: boolean },
): boolean {
  return focus.focused && focus.dirty && focus.caretAtEnd && !opts.sageMode && !opts.settled && !opts.hasRefusals && opts.isCopy !== true && opts.value.trim() !== "";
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
  /** True when the composer text matches the finished result on screen, so ghost text never overlays it. */
  readonly settled?: boolean;
  readonly sageMode?: boolean;
  readonly onToggleSage?: (origin: { x: number; y: number }) => void;
}

export function Composer({ value, parsed, canRun, askAgent, hero, placeholder, plain, settled = false, sageMode = false, onToggleSage, onChange, onRun }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const lastTyped = useRef<string | null>(null);
  const [focus, setFocus] = useState<ComposerFocus>({ focused: false, dirty: false, caretAtEnd: true });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [value, hero]);

  useEffect(() => {
    if (value !== lastTyped.current) {
      lastTyped.current = null;
      setFocus((f) => (f.dirty ? { ...f, dirty: false } : f));
    }
  }, [value]);

  const untinted = plain || sageMode;
  const copy = parseCopy(value) !== null;
  const ghost = shouldShowGhost(focus, { value, sageMode, settled, hasRefusals: parsed.refusals.length > 0, isCopy: copy }) ? (suggest(value)[0] ?? "") : "";
  const segs = untinted || copy ? [] : segments(value, parsed);
  const refusalReason = !untinted && !copy && parsed.refusals.length > 0 ? parsed.refusals.map((r) => r.reason).join(" ") : null;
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

  const syncCaret = (el: HTMLTextAreaElement, text = value) => {
    const end = el.selectionStart === text.length && el.selectionEnd === text.length;
    setFocus((f) => (f.caretAtEnd === end ? f : { ...f, caretAtEnd: end }));
  };

  const submit = () => {
    lastTyped.current = null;
    setFocus((f) => (f.dirty ? { ...f, dirty: false } : f));
    onRun();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const end = el.selectionStart === value.length && el.selectionEnd === value.length;
    if (e.key === "Tab" && ghost && end) {
      e.preventDefault();
      const accepted = value + ghost;
      lastTyped.current = accepted;
      setFocus({ focused: true, dirty: true, caretAtEnd: true });
      onChange(accepted);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canRun) submit();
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
          onFocus={(e) => {
            const end = e.currentTarget.selectionStart === value.length && e.currentTarget.selectionEnd === value.length;
            setFocus((f) => ({ ...f, focused: true, caretAtEnd: end }));
          }}
          onBlur={() => setFocus((f) => (f.focused ? { ...f, focused: false } : f))}
          onChange={(e) => {
            const next = e.target.value;
            lastTyped.current = next;
            const end = e.currentTarget.selectionStart === next.length && e.currentTarget.selectionEnd === next.length;
            setFocus({ focused: true, dirty: true, caretAtEnd: end });
            onChange(next);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => syncCaret(e.currentTarget)}
          onClick={(e) => syncCaret(e.currentTarget)}
        />
        <div className="cfoot">
          <div className="cstatus-wrap">
            <span className={!untinted && !copy && parsed.refusals.length > 0 ? "cstatus bad" : "cstatus"} role="status">
              {untinted ? null : statusText(value, parsed, canRun)}
            </span>
            {ghost && <span className="tabhint"><kbd>Tab</kbd> to accept</span>}
          </div>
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
            <button type="button" className="run" disabled={!canRun} onClick={submit} aria-label="Run the idea">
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
