import { Check } from "lucide-react";
import type { Progress } from "../../../src/core/api";

interface Props {
  readonly title: string;
  readonly steps: readonly Progress[];
  readonly onCancel?: () => void;
}

export function ProgressSteps({ title, steps, onCancel }: Props) {
  const last = steps.length - 1;
  return (
    <section className="steps" aria-live="polite" aria-label={title}>
      <div className="steps-head">
        <h2 className="eyebrow">{title}</h2>
        {onCancel && (
          <button type="button" className="steps-cancel" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      <ol>
        {steps.map((s, i) => {
          const complete = s.done !== undefined && s.total !== undefined && s.done >= s.total;
          const done = i < last || complete;
          const frac = s.done !== undefined && s.total ? Math.min(1, s.done / s.total) : done ? 1 : 0;
          return (
            <li key={s.step} data-state={done ? "done" : "active"}>
              <span className="ind">{done ? <Check size={13} strokeWidth={2.6} /> : <span className="spinner" />}</span>
              <span className="stext">{s.text}</span>
              {frac < 1 && (
                <span className="bar" aria-hidden="true"><span style={{ width: `${Math.max(6, frac * 100)}%` }} /></span>
              )}
            </li>
          );
        })}
        {steps.length === 0 && (
          <li data-state="active"><span className="ind"><span className="spinner" /></span><span className="stext">Starting the engine</span></li>
        )}
      </ol>
    </section>
  );
}
