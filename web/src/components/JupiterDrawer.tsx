/** The "Place on Jupiter" drawer: what of the tested rule Jupiter can hold, what it can't, and Phantom. Nothing is sent. */
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowUpRight, Check, Wallet, X } from "lucide-react";
import type { Version } from "../useLab";
import { orderKindText, orderText, planJupiter, sizeText } from "../jupiter/plan";
import { connectPhantom, getPhantom } from "../phantom";
import { shortId } from "../../../src/core/format";

/** Phantom connects for real when it is installed. Sign never asks it to sign: the demo only shows the order. */
type Wallet =
  | { readonly status: "none" }
  | { readonly status: "connecting" }
  | { readonly status: "connected"; readonly address: string }
  | { readonly status: "error"; readonly message: string };

interface Props {
  readonly version: Version;
  readonly onClose: () => void;
}

export function JupiterDrawer({ version, onClose }: Props) {
  const r = version.result;
  const closeRef = useRef<HTMLButtonElement>(null);
  const [wallet, setWallet] = useState<Wallet>({ status: "none" });
  const [shown, setShown] = useState(false);
  const phantom = useMemo(getPhantom, []);
  const plan = useMemo(() => {
    if (!r) return null;
    const supply = r.token.supply.circulating ?? r.token.supply.total;
    return planJupiter(r.strategy, { entryPrice: r.trades[0]?.buys[0]?.marketPrice ?? null, supply });
  }, [r]);

  useEffect(() => { closeRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!r || !plan) return null;
  const sym = r.token.symbol;
  const size = sizeText(r.strategy.size);
  const underMin = r.strategy.size.currency === "USD" && r.strategy.size.amount < 10;
  const canSign = plan.orders.length > 0 && (phantom === null || wallet.status === "connected");

  const connect = async () => {
    if (!phantom) return;
    setWallet({ status: "connecting" });
    try {
      const address = await connectPhantom(phantom);
      setWallet(address === null ? { status: "none" } : { status: "connected", address });
    } catch (e) {
      setWallet({ status: "error", message: e instanceof Error ? e.message : "Phantom could not connect." });
    }
  };

  return (
    <>
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="jtitle">
        <div className="dhead">
          <h2 id="jtitle">Place on Jupiter</h2>
          <button type="button" className="iconbtn" onClick={onClose} aria-label="Close" ref={closeRef}><X size={15} /></button>
        </div>
        {plan.orders.length === 0
          ? <div className="cant"><AlertTriangle size={15} /><div>None of this rule can become a Jupiter order. It stays a backtest.</div></div>
          : plan.orders.map((o, i) => (
            <div className="order" key={i}>
              <div className="k">{orderKindText(o)} · Mainnet{plan.orders.length > 1 ? ` · order ${i + 1} of ${plan.orders.length}` : ""}</div>
              <p>{orderText(o, sym)}</p>
            </div>
          ))}
        <dl className="facts">
          <div><dt>Size</dt><dd>{size}{underMin && <small className="warn">Under Jupiter's $10 minimum. Raise it before signing.</small>}</dd></div>
          <div><dt>Network</dt><dd>Mainnet only</dd></div>
          <div><dt>While it waits</dt><dd>{plan.orders.some((o) => o.kind === "single" || o.kind === "entry_tp_sl" || o.kind === "dca") ? `The ${size} moves into Jupiter's vault until the order fills or you cancel it.` : `The ${sym} you hold moves into Jupiter's vault until the order fills or you cancel it.`}</dd></div>
          <div><dt>Signed by</dt><dd>Phantom, from your own wallet</dd></div>
        </dl>
        {plan.cautions.map((c) => (<div key={c} className="cant warn"><AlertTriangle size={15} /><div>{c}</div></div>))}
        {plan.leftOut.length > 0 && (
          <div className="cant">
            <AlertTriangle size={15} />
            <div>
              Jupiter can't hold these parts, so they stay in backtests:
              <ul className="leftout">
                {plan.leftOut.map((l) => (<li key={l.part}><q>{l.part}</q> {l.why}</li>))}
              </ul>
            </div>
          </div>
        )}
        {shown && (
          <div className="signed">
            <div className="ok-line"><Check size={14} />Nothing was signed or sent. This is the order GeckoStrategy would hand to Jupiter's Trigger API{wallet.status === "connected" ? ` for ${shortId(wallet.address)}` : ""}.</div>
            <pre>{JSON.stringify(plan.orders, null, 2)}</pre>
          </div>
        )}
        <div className="jbtns">
          {phantom === null ? (
            <a className="btn" href="https://phantom.app/download" target="_blank" rel="noreferrer"><Wallet size={15} />Get Phantom<ArrowUpRight size={14} /></a>
          ) : wallet.status === "connected" ? (
            <span className="status"><Check size={14} /><span>Phantom connected · {shortId(wallet.address)}</span></span>
          ) : (
            <button type="button" className="btn" onClick={() => void connect()} disabled={wallet.status === "connecting"}>
              <Wallet size={15} />{wallet.status === "connecting" ? "Waiting for Phantom" : "Connect Phantom"}
            </button>
          )}
          <button type="button" className="btn primary" disabled={!canSign || shown} onClick={() => setShown(true)}>
            {shown ? "Order shown" : "Sign"}
          </button>
        </div>
        {wallet.status === "error" && <p className="tweakerr" role="alert">{wallet.message}</p>}
        <p className="fine dim">
          {phantom === null ? "Phantom isn't installed in this browser. " : ""}This is a demo, so Sign shows the order Jupiter would receive and sends nothing.
        </p>
      </aside>
    </>
  );
}
