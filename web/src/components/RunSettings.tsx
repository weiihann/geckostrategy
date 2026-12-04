import { useRef, useState } from "react";
import type { Period, Size } from "../../../src/core/strategy";
import { periodShort, readSize, sizeShort } from "../describe";

/** What a run spends on each buy, as a value on the card. Click it to type another, in USD or SOL. */
export function SizeValue({ size, onChange }: { readonly size: Size; readonly onChange: (next: Size) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancel = useRef(false);
  const text = sizeShort(size);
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
        const next = cancel.current ? null : readSize(draft);
        if (next && (next.amount !== size.amount || next.currency !== size.currency)) onChange(next);
      }}
    />
  );
}

/** The period a run covers, chosen among `choices`, which hold the current one. */
export function PeriodValue({ period, choices, onChange }: { readonly period: Period; readonly choices: readonly Period[]; readonly onChange: (next: Period) => void }) {
  const index = choices.findIndex((p) => JSON.stringify(p) === JSON.stringify(period));
  return (
    <select
      className="period-select"
      aria-label="Test period"
      value={index}
      onChange={(e) => {
        const next = choices[Number(e.target.value)];
        if (next) onChange(next);
      }}
    >
      {choices.map((p, i) => (<option key={i} value={i}>{periodShort(p)}</option>))}
    </select>
  );
}

/** The bars a program's `onBar` runs on. */
export function TimeframeValue({ timeframe, onChange }: { readonly timeframe: "hour" | "minute"; readonly onChange: (next: "hour" | "minute") => void }) {
  return (
    <select className="period-select" aria-label="Bars the program runs on" value={timeframe} onChange={(e) => onChange(e.target.value === "minute" ? "minute" : "hour")}>
      <option value="hour">hourly</option>
      <option value="minute">minute</option>
    </select>
  );
}
