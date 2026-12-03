import { useEffect } from "react";
import { PanelLeftClose, Plus, Trash2 } from "lucide-react";
import { pct } from "../../../src/core/format";
import type { HistoryEntry } from "../history";
import { Logo } from "../Logo";

interface Props {
  readonly entries: readonly HistoryEntry[];
  readonly activeId: string | null;
  readonly openingId: string | null;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onNew: () => void;
  readonly onSelect: (entry: HistoryEntry) => void;
  readonly onDelete: (runId: string) => void;
}

export function Sidebar({ entries, activeId, openingId, open, onClose, onNew, onSelect, onDelete }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && window.matchMedia("(max-width: 900px)").matches) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    <>
      {open && <div className="sb-scrim" aria-hidden="true" onClick={onClose} />}
      <aside className={open ? "sidebar open" : "sidebar"} aria-label="Past runs" aria-hidden={!open}>
        <div className="sb-inner">
        <div className="sb-head">
          <a
            className="brand"
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onNew();
            }}
          >
            <Logo size={20} />
            <span className="wordmark"><b>Gecko</b>Strategy</span>
          </a>
          <button type="button" className="sb-close" aria-label="Collapse sidebar" title="Collapse sidebar" onClick={onClose}>
            <PanelLeftClose size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="sb-act">
          <button type="button" className="sb-new" onClick={onNew}>
            <Plus size={15} strokeWidth={2.4} aria-hidden="true" />
            <span>New strategy</span>
          </button>
        </div>
        <div className="sb-list">
          {entries.length === 0 ? (
            <p className="sb-empty">No runs yet</p>
          ) : (
            <>
              <div className="sb-sec">Recents</div>
              <ul>
                {entries.map((entry) => {
                  const active = entry.runId === activeId;
                  const loading = entry.runId === openingId;
                  const tone = entry.pnlPct < 0 ? "loss" : "gain";
                  return (
                    <li
                      key={entry.runId}
                      className="sb-item"
                      data-active={active ? "true" : undefined}
                      data-loading={loading ? "true" : undefined}
                    >
                      <button
                        type="button"
                        className="sb-row"
                        aria-current={active ? "page" : undefined}
                        onClick={() => onSelect(entry)}
                      >
                        <span className="sb-top">
                          <span className="sb-sym">{entry.symbol}</span>
                          <span className={`sb-pnl ${tone}`}>{pct(entry.pnlPct)}</span>
                        </span>
                        <span className="sb-say">{entry.say}</span>
                      </button>
                      <button
                        type="button"
                        className="sb-del"
                        aria-label={`Delete ${entry.symbol} run`}
                        title="Delete run"
                        onClick={() => onDelete(entry.runId)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
        </div>
      </aside>
    </>
  );
}
