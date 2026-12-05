import type { PoolInfo } from "../../../src/core/result";
import { useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, ArrowRight, Blocks, Clock, HelpCircle } from "lucide-react";
import type { CardLine, CardPart, ParseResult } from "../../../src/core/parse";
import type { Exit, Script } from "../../../src/core/strategy";
import type { TokenCandidate } from "../../../src/core/result";
import { cardLines } from "../../../src/parse";
import { completePlan } from "../../../src/script/templates";
import type { Resource } from "../useResource";
import { TokenBlock } from "./TokenBlock";
import { CodeView } from "./CodeView";

type ValuePart = Extract<CardPart, { kind: "value" }>;
type Tone = "tok" | "entry" | "tp" | "stop" | "time" | "meta";

function exitTone(x: Exit | undefined): Tone {
  if (!x) return "tp";
  switch (x.type) {
    case "loss_pct": case "trailing_pct": return "stop";
    case "after_hours": return "time";
    case "price": case "market_cap": return x.op === "<=" ? "stop" : "tp";
    default: return "tp";
  }
}

function EditableValue({ part, tone, onCommit }: { part: ValuePart; tone: Tone; onCommit: (path: string, value: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(part.text);
  const cancel = useRef(false);
  if (!editing) {
    return (
      <button type="button" className={part.defaulted ? `val ${tone} defaulted` : `val ${tone}`} title="Change this value" onClick={() => { cancel.current = false; setDraft(part.text); setEditing(true); }}>
        {part.text}
      </button>
    );
  }
  return (
    <input
      className={`val-input ${tone}`}
      value={draft}
      autoFocus
      size={Math.max(4, draft.length + 1)}
      aria-label="New value"
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") { cancel.current = true; e.currentTarget.blur(); }
      }}
      onBlur={() => {
        setEditing(false);
        if (!cancel.current && draft.trim() !== "" && draft !== part.text) onCommit(part.path, draft);
      }}
    />
  );
}

export function Tag() {
  return <span className="tag" title="You didn't say this. Click the value to change it.">Default</span>;
}

/**
 * One card sentence. In a rule the Default tag follows the value it marks ("Buy $1,000 [Default] when…"). A repeat
 * or period pill is one phrase, so its tag goes at the end and never splits "the last 90 days".
 */
function parts(line: CardLine, tone: Tone, onCommit: (path: string, value: string) => void, tagAt: "value" | "end"): ReactNode {
  return (
    <>
      {line.parts.map((p, i) =>
        p.kind === "text" ? (
          <span key={i}>{p.text}</span>
        ) : (
          <span key={i}>
            <EditableValue part={p} tone={tone} onCommit={onCommit} />
            {tagAt === "value" && p.defaulted && <Tag />}
          </span>
        ),
      )}
      {tagAt === "end" && line.parts.some((p) => p.kind === "value" && p.defaulted) && <Tag />}
    </>
  );
}

function Glyph({ tone }: { tone: Tone }) {
  const icon = tone === "entry" ? <ArrowRight size={13} strokeWidth={2.6} /> : tone === "time" ? <Clock size={13} strokeWidth={2.4} /> : <ArrowLeft size={13} strokeWidth={2.6} />;
  return <span className={`glyph ${tone}`} aria-hidden="true">{icon}</span>;
}

interface Props {
  readonly parsed: ParseResult;
  readonly candidates: Resource<readonly TokenCandidate[]>;
  readonly pool: string | null;
  readonly pickerOpen: boolean;
  readonly examples: readonly string[];
  readonly kind: "demo" | "live";
  readonly compact: boolean;
  readonly tested: boolean;
  readonly now: Date;
  /** The pool the run on screen priced, whose fee the token card shows while that pool is the one selected. */
  readonly priced?: PoolInfo | null | undefined;
  readonly onPool: (address: string) => void;
  readonly onPicker: (open: boolean) => void;
  readonly onEditValue: (path: string, value: string) => void;
  readonly hint: ReactNode;
  readonly program: Script | null;
  /** Opens the program under the card in the code editor. Null unless the result ran that very program. */
  readonly onEdit: (() => void) | null;
}

export function StrategyCard({ parsed, candidates, pool, pickerOpen, examples, kind, compact, tested, now, priced, onPool, onPicker, onEditValue, hint, program, onEdit }: Props) {
  const draft = parsed.draft;
  const token = draft.token;
  // Defaults show before the sentence is finished, so a missing token or buy is filled in to compute them.
  const named = { ...draft, token: token ?? "?" };
  const c = completePlan(named.signal === null ? { ...named, entry: named.entry ?? { type: "at_start" } } : named, parsed.assumed ?? []);
  const lines = cardLines(draft, c.ok ? c.defaulted : [], parsed.assumed ?? []).filter((l) => l.role !== "token");

  return (
    <section className={compact ? "card compact" : "card"} aria-label="What I'll test">
      <h2 className="eyebrow">{tested ? "What I tested" : compact ? "What I'll test next" : "What I'll test"}</h2>
      {program && <p className="origin example"><Blocks size={14} aria-hidden="true" />Built from your sentence</p>}
      <TokenBlock token={token} candidates={candidates} pool={pool} pickerOpen={pickerOpen} locked={compact} examples={examples} kind={kind} now={now} priced={priced} onPool={onPool} onPicker={onPicker} onSwap={(sym) => onEditValue("/token", sym)} />
      <ol className="rules">
        {lines.map((line, i) => {
          if (line.role === "repeat" || line.role === "period") return null;
          const tone: Tone = line.role === "exit" ? exitTone(line.exit) : line.role === "token" || line.role === "size" ? "tok" : line.role;
          return (
            <li key={i} className={`rule ${tone}`}>
              <Glyph tone={tone} />
              <div className="rtext">{parts(line, tone, onEditValue, "value")}</div>
            </li>
          );
        })}
      </ol>
      <div className="card-meta">
        {lines.filter((l) => l.role === "repeat" || l.role === "period").map((line, i) => (
          <span key={i} className="def">{parts(line, "meta", onEditValue, "end")}</span>
        ))}
        {program && <span className="def">Hourly</span>}
      </div>
      {program && program.assumptions.length > 0 && (
        <div className="assumed">
          <div className="assumed-h">Choices made for you</div>
          <ul>{program.assumptions.map((a, i) => (<li key={i}>{a}</li>))}</ul>
        </div>
      )}
      {program && <CodeView source={program.source} onEdit={onEdit} />}
      {parsed.questions.map((q) => (
        <div key={q} className="question" role="status"><HelpCircle size={15} aria-hidden="true" /><span>{q}</span></div>
      ))}
      {parsed.refusals.map((r) => (
        <div key={`${r.start}-${r.end}`} className="refusal" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <div>I can't read <b>"{r.text}"</b>. {r.reason}</div>
        </div>
      ))}
      {hint}
    </section>
  );
}
