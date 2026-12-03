/**
 * The "Trade on Jupiter" drawer: the Jupiter orders the tested rule becomes, with their sizes and prices, and the
 * signing flow. With the server in live mode it places the order through the server's proxy, signed in Phantom. On
 * demo data, or with the server in mock mode, the same flow plays on a mock Jupiter in the page and Phantom is never
 * called.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Orbit, Wallet, X } from "lucide-react";
import type { OrderFamily, Session } from "../../../src/core/jupiter";
import type { RunResult } from "../../../src/core/result";
import type { Size } from "../../../src/core/strategy";
import { shortId } from "../../../src/core/format";
import type { DataSource } from "../data/source";
import { dollars } from "../text";
import { cadence, dcaTotalText, levelText, orderKindText, sizeText, type JupiterOrder, type JupiterPlan } from "../jupiter/plan";
import { EXPIRY_DAYS, JupiterFailure, cancel, jupiterApi, place, signIn, ticketCautions, ticketFor, triggerText, type JupiterApi, type Signer, type Steps } from "../jupiter/live";
import { chooseFlow, type JupiterFlow } from "../jupiter/mock";
import { connectPhantom, getPhantom } from "../phantom";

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
  /** Jupiter took the order but its deposit has not landed on chain yet. */
  readonly confirming: boolean;
  /** The token the order was funded in, which the withdrawal must return to the wallet's own account. */
  readonly mint: string;
}

type Flow =
  | { readonly kind: "ready" }
  | { readonly kind: "busy"; readonly step: string; readonly placed: PlacedOrder | null }
  | { readonly kind: "placed"; readonly placed: PlacedOrder }
  | { readonly kind: "cancelled"; readonly placed: PlacedOrder; readonly withdrawal: string }
  | { readonly kind: "failed"; readonly message: string; readonly placed: PlacedOrder | null };

/** Who the steps go to: the server's proxy and Phantom, or the mock and its wallet. */
interface Party {
  readonly api: JupiterApi;
  readonly signer: Signer;
  readonly address: string;
}

interface Props {
  readonly result: RunResult;
  /** The orders the result's rule becomes. */
  readonly jupiter: JupiterPlan;
  readonly sourceKind: DataSource["kind"];
  readonly onClose: () => void;
}

const api = jupiterApi((url, init) => fetch(url, init));
const solscan = (tx: string) => `https://solscan.io/tx/${tx}`;
const SIGN_IN_MARGIN_MS = 60_000;

/** The order's lines: what is bought, at which prices, for how much. */
function OrderRows({ order, size, symbol, nowUsd }: { readonly order: JupiterOrder; readonly size: Size; readonly symbol: string; readonly nowUsd: number | null }) {
  const amount = sizeText(size);
  if (order.kind === "dca") {
    return (
      <dl className="jrows">
        <div><dt>Each round</dt><dd>{amount} of {symbol}, every {cadence(order.everyHours)}</dd></div>
        <div><dt>Rounds</dt><dd>{order.rounds} · {dcaTotalText(size, order.rounds)} in all</dd></div>
      </dl>
    );
  }
  return (
    <dl className="jrows">
      <div><dt>Buy</dt><dd>{amount} of {symbol}</dd></div>
      <div><dt>Trigger</dt><dd>{nowUsd === null ? dollars(order.entry.usd) : triggerText(order.entry, symbol, nowUsd, order.kind === "otoco")}</dd></div>
      {order.kind === "otoco" && <div><dt>Take profit</dt><dd>{levelText(order.takeProfit, order.entry.usd)}</dd></div>}
      {order.kind === "otoco" && <div><dt>Stop</dt><dd>{levelText(order.stop, order.entry.usd)}</dd></div>}
      {nowUsd !== null && <div><dt>{symbol} now</dt><dd>{dollars(nowUsd)}</dd></div>}
    </dl>
  );
}

export function JupiterDrawer({ result, jupiter, sourceKind, onClose }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const session = useRef<{ readonly address: string; readonly session: Session } | null>(null);
  const [wallet, setWallet] = useState<WalletState>({ status: "none" });
  const [chosen, setChosen] = useState<JupiterFlow | { readonly kind: "loading" }>({ kind: "loading" });
  const [flow, setFlow] = useState<Flow>({ kind: "ready" });
  const phantom = useMemo(getPhantom, []);
  const mint = result.token.address;
  const lastPrice = result.candles.at(-1)?.[4] ?? result.token.priceUsd;

  useEffect(() => { closeRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => {
    if (lastPrice === null) {
      setChosen({ kind: "blocked", message: "This run has no price to place the order from." });
      return;
    }
    let stale = false;
    void chooseFlow({ sourceKind, api, mint, lastPrice }).then((f) => { if (!stale) setChosen(f); });
    return () => { stale = true; };
  }, [sourceKind, mint, lastPrice]);

  const sym = result.token.symbol;
  const mock = chosen.kind === "mock" ? chosen : null;
  const now = chosen.kind === "live" || chosen.kind === "mock" ? chosen.market : null;
  const market = useMemo(() => (now ? { ...now, pool: result.token.pool } : null), [now, result.token.pool]);
  const ticket = useMemo(() => (market ? ticketFor(jupiter.order, jupiter.size, market, Date.now()) : null), [jupiter, market]);
  const liveCautions = useMemo(() => (ticket && market ? ticketCautions(ticket, jupiter.size, market) : []), [ticket, jupiter.size, market]);
  const cautions = [...jupiter.cautions, ...liveCautions];
  const placed = flow.kind === "ready" ? null : flow.placed;
  const busy = flow.kind === "busy";
  const party: Party | null = mock
    ? { api: mock.mock.api, signer: mock.mock.signer, address: mock.mock.address }
    : chosen.kind === "live" && phantom !== null && wallet.status === "connected" ? { api, signer: phantom, address: wallet.address } : null;

  const connect = async () => {
    if (phantom === null) return;
    setWallet({ status: "connecting" });
    try {
      const address = await connectPhantom(phantom);
      setWallet({ status: "connected", address });
    } catch (e) {
      setWallet({ status: "error", message: e instanceof Error ? e.message : "Phantom could not connect." });
    }
  };

  /** Signs in when there is no fresh session for this wallet, then runs the step with the access token. */
  const withSession = async <T,>(p: Party, placed: PlacedOrder | null, step: (s: Steps) => Promise<T>): Promise<T> => {
    const onStep = (text: string) => setFlow({ kind: "busy", step: text, placed });
    const current = session.current;
    let token = current && current.address === p.address && Date.parse(current.session.expiresAt) - Date.now() > SIGN_IN_MARGIN_MS ? current.session.accessToken : null;
    if (token === null) {
      onStep("Signing in to Jupiter");
      const fresh = await signIn(p.api, p.signer, p.address);
      session.current = { address: p.address, session: fresh };
      token = fresh.accessToken;
    }
    return step({ ...p, token, onStep });
  };

  const failed = (e: unknown, placed: PlacedOrder | null) => {
    // A lapsed or refused token signs in again on the next try.
    if (e instanceof JupiterFailure && e.status === 401) session.current = null;
    setFlow({ kind: "failed", message: e instanceof Error ? e.message : "The order could not be placed.", placed });
  };

  const sign = async () => {
    if (party === null || ticket === null) return;
    try {
      const done = await withSession(party, null, (s) =>
        place(s, ticket).then((p) => ({ family: ticket.family, id: p.id, deposit: p.txSignature, confirming: p.depositConfirmed === false, mint: ticket.order.inputMint })),
      );
      setFlow({ kind: "placed", placed: done });
    } catch (e) {
      failed(e, null);
    }
  };

  const cancelOrder = async (placed: PlacedOrder) => {
    if (party === null) return;
    try {
      const done = await withSession(party, placed, (s) => cancel(s, placed.family, placed.id, placed.mint));
      setFlow({ kind: "cancelled", placed, withdrawal: done.txSignature });
    } catch (e) {
      failed(e, placed);
    }
  };

  const canSign = party !== null && ticket !== null && cautions.length === 0 && !busy && placed === null;
  const failure = wallet.status === "error" && mock === null ? wallet.message : flow.kind === "failed" ? flow.message : null;

  return (
    <>
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="jtitle">
        <div className="dhead">
          <h2 id="jtitle">Trade on Jupiter</h2>
          <button type="button" className="dclose" onClick={onClose} aria-label="Close" ref={closeRef}><X size={15} /></button>
        </div>
        {mock && <p className="jnote" role="status">Mock order. Nothing is sent to Jupiter or your wallet.</p>}
        {chosen.kind === "live" && <p className="jnote warn" role="status"><AlertTriangle size={15} />This is a real order on Solana mainnet. Signing sends real money from your wallet.</p>}
        <section className="jorder">
          <div className="eyebrow">{orderKindText(jupiter.order)}</div>
          <OrderRows order={jupiter.order} size={jupiter.size} symbol={sym} nowUsd={now ? now.tokenUsd : null} />
        </section>
        <dl className="facts">
          <div><dt>Size</dt><dd>{sizeText(jupiter.size)}</dd></div>
          {ticket?.family === "price" && "slippageBps" in ticket.order && ticket.order.slippageBps !== undefined && (
            <div><dt>Slippage</dt><dd>{Number((ticket.order.slippageBps / 100).toFixed(2))}% max</dd></div>
          )}
          {jupiter.order.kind !== "dca" && <div><dt>Expires</dt><dd>{EXPIRY_DAYS} days after you sign</dd></div>}
          {!mock && <div><dt>Network</dt><dd>Solana mainnet</dd></div>}
          {jupiter.leftOut.length > 0 && <div><dt>Left out</dt><dd>{jupiter.leftOut.join(", ")}</dd></div>}
        </dl>
        {cautions.map((c) => (<p key={c} className="jnote warn"><AlertTriangle size={15} />{c}</p>))}
        {chosen.kind === "loading" && <p className="jstate" role="status"><span className="spinner" /><span>Asking Jupiter for a price</span></p>}
        {chosen.kind === "blocked" && <p className="jnote warn" role="status"><AlertTriangle size={15} />{chosen.message}</p>}
        {busy && <p className="jstate" role="status"><span className="spinner" /><span>{flow.step}…</span></p>}
        {placed && (
          <div className="signed">
            <div className="ok-line">
              <Check size={14} />
              {mock
                ? <span>Mock order {placed.id} signed. Nothing was sent.</span>
                : <span>{placed.confirming ? `Order ${shortId(placed.id)} is placed. Its deposit is still confirming.` : `Order ${shortId(placed.id)} is live on Jupiter.`} <a href={placed.family === "dca" ? "https://jup.ag/recurring" : "https://jup.ag/limit"} target="_blank" rel="noreferrer">See it on jup.ag</a> · <a href={solscan(placed.deposit)} target="_blank" rel="noreferrer">Deposit on Solscan</a></span>}
            </div>
            {flow.kind === "cancelled"
              ? (
                <div className="ok-line">
                  <Check size={14} />
                  {mock ? <span>Mock order cancelled.</span> : <span>Cancelled. The vault returned the rest to your wallet. <a href={solscan(flow.withdrawal)} target="_blank" rel="noreferrer">Withdrawal on Solscan</a></span>}
                </div>
              )
              : <button type="button" className="btn" disabled={busy} onClick={() => void cancelOrder(placed)}>{mock ? "Cancel mock order" : "Cancel order"}</button>}
          </div>
        )}
        <div className="jbtns">
          {mock ? (
            <span className="jstate"><Orbit size={14} /><span>Mock wallet</span></span>
          ) : phantom === null ? (
            <a className="btn" href="https://phantom.app/download" target="_blank" rel="noreferrer"><Wallet size={15} />Get Phantom</a>
          ) : wallet.status === "connected" ? (
            <span className="jstate ok"><Check size={14} /><span>Phantom · {shortId(wallet.address)}</span></span>
          ) : (
            <button type="button" className="btn" onClick={() => void connect()} disabled={wallet.status === "connecting"}>
              <Wallet size={15} />{wallet.status === "connecting" ? "Waiting for Phantom" : "Connect Phantom"}
            </button>
          )}
          <button type="button" className="btn primary" disabled={!canSign} onClick={() => void sign()}>
            {placed ? (mock ? "Mock order placed" : "Order placed") : mock ? "Sign mock order" : "Sign and place"}
          </button>
        </div>
        {failure !== null && <p className="tweakerr" role="alert">{failure}</p>}
      </aside>
    </>
  );
}
