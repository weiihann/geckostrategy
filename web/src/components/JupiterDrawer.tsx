/**
 * The "Place on Jupiter" drawer: the one Jupiter order the tested rule becomes, what it leaves out, and the signing
 * flow. With a Jupiter key on the server it places the order through the server's proxy, signed in Phantom. On demo
 * data, or when the server has no key, the same flow plays on a mock Jupiter in the page and Phantom is never called.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowUpRight, Check, FlaskConical, Wallet, X } from "lucide-react";
import type { Version } from "../useLab";
import type { DataSource } from "../data/source";
import { buys, orderKindText, orderText, planJupiter, sizeText, type JupiterOrder } from "../jupiter/plan";
import { EXPIRY_DAYS, JupiterFailure, cancel, crossedLevels, jupiterApi, place, signIn, ticketFor, ticketLevels, type JupiterApi, type Signer, type Steps } from "../jupiter/live";
import { MOCK_LINE, chooseFlow, type JupiterFlow } from "../jupiter/mock";
import { connectPhantom, getPhantom } from "../phantom";
import { shortId } from "../../../src/core/format";
import type { OrderFamily, Session } from "../../../src/core/jupiter";
import { dollars } from "../text";

/** Phantom connects for real when it is installed. */
type WalletState =
  | { readonly status: "none" }
  | { readonly status: "connecting" }
  | { readonly status: "connected"; readonly address: string }
  | { readonly status: "error"; readonly message: string };

interface PlacedOrder {
  readonly family: OrderFamily;
  readonly id: string;
  readonly deposit: string;
}

type Flow =
  | { readonly kind: "ready" }
  | { readonly kind: "busy"; readonly text: string; readonly order: PlacedOrder | null }
  | { readonly kind: "placed"; readonly order: PlacedOrder }
  | { readonly kind: "cancelled"; readonly order: PlacedOrder; readonly withdrawal: string }
  | { readonly kind: "failed"; readonly message: string; readonly order: PlacedOrder | null };

/** Who the steps go to: the server's proxy and Phantom, or the mock and its wallet. */
interface Party {
  readonly api: JupiterApi;
  readonly signer: Signer;
  readonly address: string;
}

interface Props {
  readonly version: Version;
  readonly sourceKind: DataSource["kind"];
  readonly onClose: () => void;
}

const api = jupiterApi((url, init) => fetch(url, init));
const solscan = (tx: string) => `https://solscan.io/tx/${tx}`;
const SIGN_IN_MARGIN_MS = 60_000;

export function JupiterDrawer({ version, sourceKind, onClose }: Props) {
  const r = version.result;
  const closeRef = useRef<HTMLButtonElement>(null);
  const session = useRef<{ readonly address: string; readonly session: Session } | null>(null);
  const [wallet, setWallet] = useState<WalletState>({ status: "none" });
  const [jupiter, setJupiter] = useState<JupiterFlow | { readonly kind: "loading" }>({ kind: "loading" });
  const [flow, setFlow] = useState<Flow>({ kind: "ready" });
  const phantom = useMemo(getPhantom, []);
  const plan = useMemo(() => {
    if (!r) return null;
    const supply = r.token.supply.circulating ?? r.token.supply.total;
    const rounds = r.trades.reduce((n, t) => n + t.buys.filter((b) => b.reason === "schedule").length, 0);
    return planJupiter(r.strategy, { entryPrice: r.trades[0]?.buys[0]?.marketPrice ?? null, supply, rounds });
  }, [r]);
  const mint = r?.token.address ?? null;
  const lastPrice = r ? (r.candles.at(-1)?.[4] ?? r.token.priceUsd) : null;

  useEffect(() => { closeRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => {
    if (mint === null) return;
    if (lastPrice === null) {
      setJupiter({ kind: "blocked", message: "This run has no price to place the order from." });
      return;
    }
    let stale = false;
    void chooseFlow({ sourceKind, api, mint, lastPrice }).then((f) => { if (!stale) setJupiter(f); });
    return () => { stale = true; };
  }, [sourceKind, mint, lastPrice]);

  if (!r || !plan) return null;
  const sym = r.token.symbol;
  const size = sizeText(plan.size);
  const order = plan.order;
  const underMin = plan.size.currency === "USD" && plan.size.amount < 10;
  const mock = jupiter.kind === "mock" ? jupiter : null;
  const now = jupiter.kind === "live" || jupiter.kind === "mock" ? jupiter.market : null;
  const preview = order && now ? ticketFor(order, plan.size, now, Date.now()) : null;
  const levels = preview ? ticketLevels(preview) : [];
  const crossed = preview && now ? crossedLevels(preview, now) : [];
  const placedOrder = flow.kind === "ready" ? null : flow.order;
  const busy = flow.kind === "busy";
  const party: Party | null = mock
    ? { api: mock.mock.api, signer: mock.mock.signer, address: mock.mock.address }
    : jupiter.kind === "live" && phantom && wallet.status === "connected" ? { api, signer: phantom, address: wallet.address } : null;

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

  /** Signs in when there is no fresh session for this wallet, then runs the step with the access token. */
  const withSession = async <T,>(p: Party, order: PlacedOrder | null, step: (s: Steps) => Promise<T>): Promise<T> => {
    const onStep = (text: string) => setFlow({ kind: "busy", text: mock ? text.replace("Phantom", "the mock wallet") : text, order });
    const current = session.current;
    let token = current && current.address === p.address && Date.parse(current.session.expiresAt) - Date.now() > SIGN_IN_MARGIN_MS ? current.session.accessToken : null;
    if (token === null) {
      onStep("Sign in to Jupiter in Phantom");
      const fresh = await signIn(p.api, p.signer, p.address);
      session.current = { address: p.address, session: fresh };
      token = fresh.accessToken;
    }
    return step({ ...p, token, onStep });
  };

  const failed = (e: unknown, order: PlacedOrder | null) => {
    // A lapsed or refused token signs in again on the next try.
    if (e instanceof JupiterFailure && e.status === 401) session.current = null;
    setFlow({ kind: "failed", message: e instanceof Error ? e.message : "The order could not be placed.", order });
  };

  const sign = async () => {
    if (!party || !order || !now) return;
    try {
      const placed = await withSession(party, null, (s) => {
        const t = ticketFor(order, plan.size, now, Date.now());
        return place(s, t).then((p) => ({ family: t.family, id: p.id, deposit: p.txSignature }));
      });
      setFlow({ kind: "placed", order: placed });
    } catch (e) {
      failed(e, null);
    }
  };

  const cancelOrder = async (placed: PlacedOrder) => {
    if (!party) return;
    try {
      const done = await withSession(party, placed, (s) => cancel(s, placed.family, placed.id));
      setFlow({ kind: "cancelled", order: placed, withdrawal: done.txSignature });
    } catch (e) {
      failed(e, placed);
    }
  };

  const canSign = order !== null && party !== null && crossed.length === 0 && !busy && placedOrder === null;

  return (
    <>
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="jtitle">
        <div className="dhead">
          <h2 id="jtitle">Place on Jupiter</h2>
          <button type="button" className="iconbtn" onClick={onClose} aria-label="Close" ref={closeRef}><X size={15} /></button>
        </div>
        {mock && (
          <div className="cant warn" role="status">
            <FlaskConical size={15} />
            <div><strong>Mock order.</strong> {MOCK_LINE}</div>
          </div>
        )}
        {order === null
          ? <div className="cant"><AlertTriangle size={15} /><div>None of this rule can become a Jupiter order. It stays a backtest.</div></div>
          : (
            <div className="order">
              <div className="k">{orderKindText(order)} · {mock ? "Mock order" : "Mainnet"}</div>
              <p>{orderText(order, plan.size, sym)}</p>
              {now && levels.length > 0 && (
                <p className="dim">{levels.map((l) => `${l.label} ${dollars(l.usd)}`).join(" · ")} · {sym} is {dollars(now.tokenUsd)} {mock ? "at the end of the run" : "on Jupiter now"}</p>
              )}
            </div>
          )}
        <dl className="facts">
          <div><dt>Size</dt><dd>{size}{underMin && <small className="warn">Under Jupiter's $10 minimum. Raise it before signing.</small>}</dd></div>
          <div><dt>Network</dt><dd>{mock ? "None. The mock runs in this page" : "Mainnet only"}</dd></div>
          {order && <div><dt>While it waits</dt><dd>{waitText(order, size, sym)}</dd></div>}
          {order && order.kind !== "dca" && <div><dt>Expires</dt><dd>{EXPIRY_DAYS} days after you sign. What it still holds stays in the vault until you cancel.</dd></div>}
          <div><dt>Signed by</dt><dd>{mock ? "A mock wallet in this page, never Phantom" : "Phantom, from your own wallet"}</dd></div>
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
        {jupiter.kind === "loading" && <p className="fine dim" role="status">Asking Jupiter for {sym}'s price…</p>}
        {jupiter.kind === "blocked" && <div className="cant warn" role="status"><AlertTriangle size={15} /><div>{jupiter.message}</div></div>}
        {crossed.length > 0 && (
          <div className="cant warn" role="alert">
            <AlertTriangle size={15} />
            <div>
              {crossed.map((c) => <p key={c}>{c}</p>)}
              <p>Change the level on the card and run it again before signing.</p>
            </div>
          </div>
        )}
        {busy && <p className="status" role="status"><span>{flow.text}…</span></p>}
        {placedOrder && (
          <div className="signed">
            <div className="ok-line">
              <Check size={14} />
              {mock ? (
                <span>Mock order {placedOrder.id} {flow.kind === "cancelled" ? "was placed" : "is placed"} in this page. Jupiter never saw it.</span>
              ) : (
                <span>
                  Order {shortId(placedOrder.id)} {flow.kind === "cancelled" ? "was placed on Jupiter" : "is live on Jupiter"}.{" "}
                  <a href={placedOrder.family === "dca" ? "https://jup.ag/recurring" : "https://jup.ag/limit"} target="_blank" rel="noreferrer">See it on jup.ag</a> ·{" "}
                  <a href={solscan(placedOrder.deposit)} target="_blank" rel="noreferrer">Deposit on Solscan</a>
                </span>
              )}
            </div>
            {flow.kind === "cancelled"
              ? (
                <div className="ok-line">
                  <Check size={14} />
                  {mock
                    ? <span>Mock order cancelled. The mock vault returned the rest to the mock wallet.</span>
                    : <span>Cancelled. The vault returned the rest to your wallet. <a href={solscan(flow.withdrawal)} target="_blank" rel="noreferrer">Withdrawal on Solscan</a></span>}
                </div>
              )
              : <button type="button" className="btn" disabled={busy} onClick={() => void cancelOrder(placedOrder)}>{mock ? "Cancel mock order" : "Cancel order"}</button>}
          </div>
        )}
        <div className="jbtns">
          {mock ? (
            <span className="status"><FlaskConical size={14} /><span>Mock wallet · {shortId(mock.mock.address)}</span></span>
          ) : phantom === null ? (
            <a className="btn" href="https://phantom.app/download" target="_blank" rel="noreferrer"><Wallet size={15} />Get Phantom<ArrowUpRight size={14} /></a>
          ) : wallet.status === "connected" ? (
            <span className="status"><Check size={14} /><span>Phantom connected · {shortId(wallet.address)}</span></span>
          ) : (
            <button type="button" className="btn" onClick={() => void connect()} disabled={wallet.status === "connecting"}>
              <Wallet size={15} />{wallet.status === "connecting" ? "Waiting for Phantom" : "Connect Phantom"}
            </button>
          )}
          <button type="button" className="btn primary" disabled={!canSign} onClick={() => void sign()}>
            {placedOrder ? (mock ? "Mock order placed" : "Order placed") : mock ? "Sign mock order" : "Sign"}
          </button>
        </div>
        {!mock && wallet.status === "error" && <p className="tweakerr" role="alert">{wallet.message}</p>}
        {flow.kind === "failed" && <p className="tweakerr" role="alert">{flow.message}</p>}
        <p className="fine dim">
          {mock
            ? mock.why === "demo"
              ? "This is demo data, so the order plays on a mock Jupiter in this page."
              : "This server has no Jupiter API key, so the order plays on a mock Jupiter in this page."
            : `${phantom === null ? "Phantom isn't installed in this browser. " : ""}This places a real order on Solana mainnet. Phantom asks you to sign in to Jupiter, then to approve the deposit into your Jupiter vault. Slippage is Jupiter's default.`}
        </p>
      </aside>
    </>
  );
}

function waitText(o: JupiterOrder, size: string, sym: string): string {
  if (o.kind === "dca") return `${o.rounds} rounds of ${size} move into Jupiter's vault at once and are spent one round every interval. Cancel returns what is left.`;
  return buys(o)
    ? `The ${size} moves into Jupiter's vault until the order fills or you cancel it.`
    : `${size} worth of your ${sym} moves into Jupiter's vault until the order fills or you cancel it.`;
}
