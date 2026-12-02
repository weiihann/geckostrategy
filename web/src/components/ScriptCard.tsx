/**
 * The card for a script: what the program does in plain sentences, what it assumed, the token and its pool, the size
 * and period, and the code itself. A new size, period or pool runs the same script again without asking Claude.
 */
import { useRef, useState } from "react";
import { ChevronRight, Code2, FlaskConical, Sparkles } from "lucide-react";
import type { TokenCandidate } from "../../../src/core/result";
import type { Defaulted, Period, Script } from "../../../src/core/strategy";
import { EXAMPLE_SCRIPTS } from "../../../src/script/examples";
import { PERIOD_CHOICES, periodShort, readSize, sizeShort } from "../describe";
import type { Resource } from "../useResource";
import type { ShownScript } from "../useLab";
import { Tag } from "./StrategyCard";
import { TokenBlock } from "./TokenBlock";

/** A bundled example rather than one Claude wrote. The card and composer never call an example Claude's. */
export function isExampleScript(script: Script): boolean {
  return EXAMPLE_SCRIPTS.some((e) => e.script.source === script.source);
}

function SizeValue({ script, onChange }: { script: Script; onChange: (next: Script) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancel = useRef(false);
  const text = sizeShort(script.size);
  if (!editing) {
    return (
      <button type="button" className="val meta" title="Change the size" onClick={() => { cancel.current = false; setDraft(text); setEditing(true); }}>
        {text}
      </button>
    );
  }
  return (
    <input
      className="val-input meta"
      value={draft}
      autoFocus
      size={Math.max(4, draft.length + 1)}
      aria-label="Spend on each buy, in USD or SOL"
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") { cancel.current = true; e.currentTarget.blur(); }
      }}
      onBlur={() => {
        setEditing(false);
        const size = cancel.current ? null : readSize(draft);
        if (size && (size.amount !== script.size.amount || size.currency !== script.size.currency)) onChange({ ...script, size });
      }}
    />
  );
}

function PeriodValue({ script, onChange }: { script: Script; onChange: (next: Script) => void }) {
  const key = JSON.stringify(script.period);
  const choices: readonly Period[] = PERIOD_CHOICES.some((p) => JSON.stringify(p) === key) ? PERIOD_CHOICES : [script.period, ...PERIOD_CHOICES];
  const index = choices.findIndex((p) => JSON.stringify(p) === key);
  return (
    <select
      className="period-select"
      aria-label="Test period"
      value={index}
      onChange={(e) => {
        const period = choices[Number(e.target.value)];
        if (period) onChange({ ...script, period });
      }}
    >
      {choices.map((p, i) => (<option key={i} value={i}>{periodShort(p)}</option>))}
    </select>
  );
}

interface Props {
  readonly shown: ShownScript;
  readonly candidates: Resource<readonly TokenCandidate[]>;
  readonly pool: string | null;
  readonly pickerOpen: boolean;
  readonly examples: readonly string[];
  readonly kind: "demo" | "live";
  readonly compact: boolean;
  /** The card shows the script the current result ran. */
  readonly tested: boolean;
  readonly now: Date;
  readonly onPool: (address: string) => void;
  readonly onPicker: (open: boolean) => void;
  /** The same program with a new token, size or period. `cleared` is the default the trader just replaced. */
  readonly onChange: (script: Script, cleared: Defaulted | null) => void;
}

export function ScriptCard({ shown, candidates, pool, pickerOpen, examples, kind, compact, tested, now, onPool, onPicker, onChange }: Props) {
  const { script, defaulted } = shown;
  const example = isExampleScript(script);
  return (
    <section className={compact ? "card script-card compact" : "card script-card"} aria-label="The script I'll test">
      <h2 className="eyebrow">{tested ? "What I tested" : "What I'll test"}</h2>
      <p className={example ? "origin example" : "origin"}>
        {example ? <FlaskConical size={14} aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
        {example ? "Example script, written by hand" : "Claude wrote this script"}
      </p>
      <TokenBlock
        token={script.token}
        candidates={candidates}
        pool={pool}
        pickerOpen={pickerOpen}
        locked={false}
        examples={examples}
        kind={kind}
        now={now}
        onPool={onPool}
        onPicker={onPicker}
        onSwap={(sym) => onChange({ ...script, token: sym }, null)}
      />
      <ol className="rules">
        {script.summary.map((line, i) => (
          <li key={i} className="rule meta">
            <span className="glyph meta" aria-hidden="true"><ChevronRight size={13} strokeWidth={2.6} /></span>
            <div className="rtext">{line}</div>
          </li>
        ))}
      </ol>
      <div className="card-meta">
        <span className="def">Spends <SizeValue script={script} onChange={(next) => onChange(next, "size")} /> on each buy{defaulted.includes("size") && <Tag />}</span>
        <span className="def">Over the <PeriodValue script={script} onChange={(next) => onChange(next, "period")} />{defaulted.includes("period") && <Tag />}</span>
      </div>
      {script.assumptions.length > 0 && (
        <div className="assumed">
          <div className="assumed-h">{example ? "Choices the script makes" : "Choices Claude made for you"}</div>
          <ul>{script.assumptions.map((a, i) => (<li key={i}>{a}</li>))}</ul>
        </div>
      )}
      <details className="code">
        <summary><Code2 size={14} aria-hidden="true" />View code</summary>
        <pre><code>{script.source}</code></pre>
      </details>
      {!compact && <p className="card-foot">Change the size, period or pool and the same script runs again, with no new call to Claude.</p>}
    </section>
  );
}
