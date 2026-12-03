import { useEffect, useRef, useState } from "react";
import { Check, Copy, Plug } from "lucide-react";

export function ConnectAgent({ label = "Connect your AI agent", inline = false }: { label?: string; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) {
      setCopied(false);
      return;
    }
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
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  const url = `${location.origin}/mcp`;
  return (
    <div className={inline ? "connect inline" : "connect"} ref={ref}>
      <button type="button" className={inline ? "connect-btn inline" : "connect-btn"} aria-expanded={open} data-open={open} onClick={() => setOpen(!open)}>
        <Plug size={14} aria-hidden="true" />{label}
      </button>
      {open && (
        <div className="connect-pop" role="dialog" aria-label="Connect your AI agent">
          <span className="cx-label">MCP URL</span>
          <div className="cx-field">
            <code>{url}</code>
            <button
              type="button"
              className="cx-copy"
              aria-label={copied ? "Copied" : "Copy MCP URL"}
              onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}
            >
              {copied ? <Check size={14} strokeWidth={2.4} /> : <Copy size={14} />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
