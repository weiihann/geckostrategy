/** The token a card tests and the pool that prices it, with the picker to choose another pool. */
import { useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { TokenCandidate } from "../../../src/core/result";
import { compactUsd, shortId } from "../../../src/core/format";
import { parseStrategy } from "../../../src/parse";
import { dollars } from "../text";
import type { Resource } from "../useResource";
import { Credit } from "./Credit";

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
  readonly token: string | null;
  readonly candidates: Resource<readonly TokenCandidate[]>;
  readonly pool: string | null;
  readonly pickerOpen: boolean;
  /** The pool can't change here, as on a rule card after its run. */
  readonly locked: boolean;
  readonly examples: readonly string[];
  readonly kind: "demo" | "live";
  readonly now: Date;
  readonly onPool: (address: string) => void;
  readonly onPicker: (open: boolean) => void;
  /** Swaps in a token the source knows, for a token it doesn't. */
  readonly onSwap: (symbol: string) => void;
}

export function TokenBlock({ token, candidates, pool, pickerOpen, locked, examples, kind, now, onPool, onPicker, onSwap }: Props): ReactNode {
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
    // The tokens the examples name are bundled, so swapping one in keeps the trader's idea and makes it runnable.
    const known = [...new Set(examples.map((ex) => parseStrategy(ex, { now }).draft.token).filter((t) => t !== null))];
    return (
      <div className="unknown">
        <div className="tokrow">
          <Disc image={null} symbol={token} size="lg" />
          <div>
            <div className="tname">{kind === "demo" ? `${token} isn't in this demo.` : `No Solana pool for ${token}.`}</div>
            <div className="tmeta">{kind === "demo" ? "The demo ships a fixed set of tokens. Keep your idea and swap in one of these:" : "CoinGecko found nothing under that name. Check it, paste the mint, or keep your idea and swap in one of these:"}</div>
          </div>
        </div>
        <div className="chips small">
          {known.map((sym) => (<button key={sym} type="button" className="chip-ex" onClick={() => onSwap(sym)}>{sym}</button>))}
        </div>
      </div>
    );
  }
  const selected = list.find((k) => k.pool.address === pool) ?? list[0]!;
  const p = selected.pool;
  return (
    <div className="tokwrap">
      <button type="button" className="tokrow" aria-haspopup="listbox" aria-expanded={pickerOpen} data-open={pickerOpen} onClick={() => onPicker(!pickerOpen)} disabled={locked}>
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
        {!locked && <ChevronDown size={16} className="chev" aria-hidden="true" />}
      </button>
      {pickerOpen && !locked && (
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
}
