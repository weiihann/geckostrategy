/** Type a change in plain English; it becomes the next version. */
import { useState } from "react";
import type { Version } from "../useLab";
import { applyEdit, parseStrategy } from "../../../src/parse";

interface Props {
  readonly base: Version | null;
  readonly now: Date;
  readonly busy: boolean;
  readonly onRun: (text: string, parent: number | null) => void;
}

export function TweakBar({ base, now, busy, onRun }: Props) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!base) return null;
  const submit = () => {
    const edit = value.trim();
    if (!edit) return;
    const next = applyEdit(base.text, parseStrategy(base.text, { now }), edit, { now });
    if (next === null) {
      setError(`I can't read "${edit}". Try "make the stop 15%" or "take profit at $0.20".`);
      return;
    }
    setError(null);
    setValue("");
    onRun(next, base.n);
  };
  return (
    <div className="tweak-block">
      <label className="eyebrow" htmlFor="tweak">Change v{base.n}</label>
      <div className="tweak">
        <input
          id="tweak"
          value={value}
          placeholder='Try a change, like "make the stop 15%"'
          autoComplete="off"
          spellCheck={false}
          className={error ? "err" : undefined}
          onChange={(e) => { setValue(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }}
        />
        <button type="button" className="btn" onClick={submit} disabled={busy || value.trim() === ""}>Run</button>
      </div>
      {error && <p className="tweakerr" role="alert">{error}</p>}
    </div>
  );
}
