import { useEffect, useRef, useState } from "react";
import { Check, Copy, Plug } from "lucide-react";

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <div className="cx-row">
      <span className="cx-label">{label}</span>
      <div className="cx-field">
        <code>{value}</code>
        <button type="button" className="cx-copy" aria-label={copied ? "Copied" : `Copy ${label}`} onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>
          {copied ? <Check size={14} strokeWidth={2.4} /> : <Copy size={14} />}
        </button>
      </div>
    </div>
  );
}

export function ConnectAgent({ label = "Connect your AI agent", inline = false }: { label?: string; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const url = `${location.origin}/mcp`;
  return (
    <div className={inline ? "connect inline" : "connect"} ref={ref}>
      <button type="button" className={inline ? "connect-btn inline" : "connect-btn"} aria-expanded={open} data-open={open} onClick={() => setOpen(!open)}>
        <Plug size={14} aria-hidden="true" />{label}
      </button>
      {open && (
        <div className="connect-pop" role="dialog" aria-label="Connect your AI agent">
          <CopyRow label="MCP URL" value={url} />
          <CopyRow label="Claude Code" value={`claude mcp add --transport http geckostrategy ${url}`} />
        </div>
      )}
    </div>
  );
}
