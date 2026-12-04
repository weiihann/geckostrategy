import { Code2, PenLine } from "lucide-react";

interface Props {
  readonly source: string;
  /** Shown open, as the trader's own program is beside its result. */
  readonly open?: boolean;
  /** Opens the program in the code editor. Null where it cannot be run again from there, as on a rule run. */
  readonly onEdit: (() => void) | null;
}

/** A program under a card. `Edit code` sits in its header wherever the program can go back to the editor. */
export function CodeView({ source, open = false, onEdit }: Props) {
  return (
    <details className="code" open={open}>
      <summary>
        <Code2 size={14} aria-hidden="true" />
        <span className="code-closed">View code</span>
        <span className="code-open">Code</span>
        {onEdit !== null && (
          <button
            type="button"
            className="code-edit"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onEdit();
            }}
          >
            <PenLine size={13} aria-hidden="true" />Edit code
          </button>
        )}
      </summary>
      <pre><code>{source}</code></pre>
    </details>
  );
}
