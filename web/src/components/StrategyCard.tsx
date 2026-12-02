/** What the engine will run: the token and its pool, one sentence per rule with editable values, defaults, refusals and questions. */
import { useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, ArrowRight, Check, ChevronDown, Clock, HelpCircle } from "lucide-react";
import type { CardLine, CardPart, ParseResult } from "../../../src/core/parse";
import { complete } from "../../../src/core/strategy";
import type { Exit } from "../../../src/core/strategy";
import type { TokenCandidate } from "../../../src/core/result";
import { compactUsd, shortId } from "../../../src/core/format";
import { dollars } from "../text";
import { cardLines, parseStrategy } from "../../../src/parse";
import type { Resource } from "../useResource";
import { Credit } from "./Credit";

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

function Tag() {
  return <span className="tag">Default</span>;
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

function Disc({ image, symbol, size }: { image: string | null; symbol: string; size: "lg" | "sm" }) {
  const [failed, setFailed] = useState(false);
  if (image && !failed) return <img className={`disc img ${size}`} src={image} alt="" onError={() => setFailed(true)} />;
  return <span className={`disc ${size}`} aria-hidden="true">{symbol.slice(0, 1)}</span>;
}

function feeText(bps: number | null): string {
  return bps === null ? "fee not listed" : `fee ${bps % 100 === 0 ? bps / 100 : (bps / 100).toFixed(2)}%`;
}

function liquidityText(usd: number | null): string {
  return usd === null ? "liquidity unknown" : `${compactUsd(usd)} liquidity`;
}

interface Props {
  readonly parsed: ParseResult;
  readonly candidates: Resource<readonly TokenCandidate[]>;
  readonly pool: string | null;
  readonly pickerOpen: boolean;
  readonly examples: readonly string[];
  readonly kind: "demo" | "live";
  readonly compact: boolean;
  /** The version whose sentence the card shows, or null when the sentence has changed since the last run. */
  readonly tested: number | null;
  readonly now: Date;
  readonly onPool: (address: string) => void;
  readonly onPicker: (open: boolean) => void;
  readonly onEditValue: (path: string, value: string) => void;
}

export function StrategyCard({ parsed, candidates, pool, pickerOpen, examples, kind, compact, tested, now, onPool, onPicker, onEditValue }: Props) {
  const token = parsed.draft.token;
  const provisional = { ...parsed.draft, token: token ?? "?", entry: parsed.draft.entry ?? { type: "at_start" as const } };
  const c = complete(provisional);
  const lines = cardLines(parsed.draft, c.ok ? c.defaulted : [], parsed.assumed ?? []).filter((l) => l.role !== "token");
  let exitIndex = -1;

  const tokenBlock = (): ReactNode => {
    if (token === null) {
      return (
        <div className="tokrow question">
          <span className="disc lg" aria-hidden="true">?</span>
          <div>
            <div className="tname">Which token?</div>
            <div className="tmeta">Name a token, like WIF, POPCAT or JUP.</div>
          </div>
        </div>
      );
    }
    if (candidates.status === "loading") {
      return (
        <div className="tokrow">
          <span className="disc lg"><span className="spinner" /></span>
          <div><div className="tname">{token}</div><div className="tmeta">Looking it up on CoinGecko</div></div>
        </div>
      );
    }
    if (candidates.status === "error") {
      return (
        <div className="tokrow">
          <Disc image={null} symbol={token} size="lg" />
          <div><div className="tname">{token}</div><div className="tmeta">Couldn't look it up. {candidates.error.message}</div></div>
        </div>
      );
    }
    const list = candidates.data;
    if (list.length === 0) {
      // The tokens the examples name are bundled, so swapping one in keeps the trader's rule and makes it runnable.
      const known = [...new Set(examples.map((ex) => parseStrategy(ex, { now }).draft.token).filter((t) => t !== null))];
      return (
        <div className="unknown">
          <div className="tokrow">
            <Disc image={null} symbol={token} size="lg" />
            <div>
              <div className="tname">{kind === "demo" ? `${token} isn't in this demo.` : `No Solana pool for ${token}.`}</div>
              <div className="tmeta">{kind === "demo" ? "The demo ships a fixed set of tokens. Keep your rule and swap in one of these:" : "CoinGecko found nothing under that name. Check it, paste the mint, or keep your rule and swap in one of these:"}</div>
            </div>
          </div>
          <div className="chips small">
            {known.map((sym) => (<button key={sym} type="button" className="chip-ex" onClick={() => onEditValue("/token", sym)}>{sym}</button>))}
          </div>
        </div>
      );
    }
    const selected = list.find((k) => k.pool.address === pool) ?? list[0]!;
    const p = selected.pool;
    return (
      <div className="tokwrap">
        <button type="button" className="tokrow" aria-haspopup="listbox" aria-expanded={pickerOpen} data-open={pickerOpen} onClick={() => onPicker(!pickerOpen)} disabled={compact}>
          <Disc image={selected.image} symbol={selected.symbol} size="lg" />
          <div className="ttext">
            <div className="tname">{selected.symbol} <span className="tk">{selected.name}</span></div>
            <div className="tmeta">priced from {p.name} · {liquidityText(p.liquidityUsd)} · {feeText(p.feeBps)}</div>
            <div className="tprice">
              {selected.priceUsd !== null && <b>{dollars(selected.priceUsd)}</b>}
              <Credit kind="data" />
              {shortId(selected.address) !== selected.address && <span className="tmint">{shortId(selected.address)}</span>}
            </div>
          </div>
          {!compact && <ChevronDown size={16} className="chev" aria-hidden="true" />}
        </button>
        {pickerOpen && !compact && (
          <ul className="picker" role="listbox" aria-label="Which pool prices it">
            <li className="phead">Which pool prices it</li>
            {list.map((k) => (
              <li key={k.pool.address}>
                <button type="button" className="pick" role="option" aria-selected={k.pool.address === selected.pool.address} onClick={() => { onPool(k.pool.address); onPicker(false); }}>
                  <Disc image={k.image} symbol={k.symbol} size="sm" />
                  <span className="ptext"><span className="pn">{k.pool.name}</span><span className="pm">{liquidityText(k.pool.liquidityUsd)} · {k.pool.dex}</span></span>
                  {k.pool.address === selected.pool.address && <Check size={15} className="ok" aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  return (
    <section className={compact ? "card compact" : "card"} aria-label="What I'll test">
      <h2 className="eyebrow">{tested !== null ? `What v${tested} tested` : compact ? "What I'll test next" : "What I'll test"}</h2>
      {tokenBlock()}
      <ol className="rules">
        {lines.map((line, i) => {
          if (line.role === "repeat" || line.role === "period") return null;
          const exit = line.role === "exit" ? parsed.draft.exits[++exitIndex] : undefined;
          const tone: Tone = line.role === "exit" ? exitTone(exit) : line.role === "token" || line.role === "size" ? "tok" : line.role;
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
      </div>
      {parsed.questions.map((q) => (
        <div key={q} className="question" role="status"><HelpCircle size={15} aria-hidden="true" /><span>{q}</span></div>
      ))}
      {parsed.refusals.map((r) => (
        <div key={`${r.start}-${r.end}`} className="refusal" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <div>I can't read <b>"{r.text}"</b>. {r.reason}</div>
        </div>
      ))}
      {!compact && <p className="card-foot">Values you didn't state carry a <Tag /> tag. Click any value to change it.</p>}
    </section>
  );
}
