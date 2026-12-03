/**
 * The "Trade on Jupiter" drawer: the Jupiter orders the tested rule becomes, with their sizes and prices, and the
 * signing flow. The server's mode picks the flow (mock.ts):
 *
 * - mock, on demo data or a server in mock mode: the flow plays on a mock Jupiter in the page and no wallet is called.
 *   A visitor on a rehearsal server with no wallet can ask for the same mock.
 * - rehearsal: the connected wallet signs Jupiter's challenge and, once the reader passed it, the deposit Jupiter
 *   crafted. Solana then simulates the signed deposit, which is dropped. Nothing is placed or sent.
 * - live: the order is placed through the server's proxy, signed by the connected wallet, and can be cancelled.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Orbit, X } from "lucide-react";
import { SOL_MINT, USDC_MINT, type Crafted, type OrderFamily, type Session } from "../../../src/core/jupiter";
import type { BalanceChange, SimulationOutcome } from "../../../src/core/solana";
import type { RunResult } from "../../../src/core/result";
import type { Size } from "../../../src/core/strategy";
import { shortId } from "../../../src/core/format";
import type { DataSource } from "../data/source";
import { MINUS, dollars, int } from "../text";
import { cadence, dcaTotalText, levelText, orderKindText, sizeText, type JupiterOrder, type JupiterPlan } from "../jupiter/plan";
import { EXPIRY_DAYS, JupiterFailure, cancel, jupiterApi, place, signIn, ticketCautions, ticketFor, triggerText, type JupiterApi, type Signer, type Steps } from "../jupiter/live";
import { chooseFlow, mockFlow, type JupiterFlow } from "../jupiter/mock";
import { rehearse, simulateVia, type Simulate } from "../jupiter/rehearsal";
import { signerOf, useWallet } from "../wallet";
import { solText, usdcText } from "../wallet/amounts";
import { WalletConnect } from "./WalletButton";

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
  | { readonly kind: "rehearsed"; readonly crafted: Crafted; readonly checked: string; readonly outcome: SimulationOutcome }
  | { readonly kind: "failed"; readonly message: string; readonly placed: PlacedOrder | null };

/** Who the steps go to: the server's proxy and the wallet, or the mock and its wallet. */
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
const simulate: Simulate = simulateVia((url, init) => fetch(url, init));
const solscan = (tx: string) => `https://solscan.io/tx/${tx}`;
const SIGN_IN_MARGIN_MS = 60_000;
const SIGN_IN = "Signing in to Jupiter";
const DRAWER_TRANSITION_MS = 240;
const FOCUSABLE_SELECTOR = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

/** The rehearsal's steps in the order the flow announces them, and how each reads in the checklist. */
const REHEARSAL_STEPS: ReadonlyMap<string, string> = new Map([
  [SIGN_IN, SIGN_IN],
  ["Opening your Jupiter vault", "Opening your Jupiter vault"],
  ["Preparing the deposit", "Preparing the deposit"],
  ["Checking the deposit", "Checking the deposit"],
  ["Approve the deposit", "Your wallet signs the deposit"],
  ["Simulating on Solana", "Simulating the deposit on Solana"],
]);

function triggerLaterLine(order: JupiterOrder): string {
  if (order.kind === "dca") {
    return `The ${order.rounds} recurring buys every ${cadence(order.everyHours)} happen later on Jupiter's schedule. Nothing can simulate those ahead of time.`;
  }
  return `The buy at ${dollars(order.entry.usd)} happens later, when Jupiter sees the price cross. Nothing can simulate that ahead of time.`;
}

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

/** The rehearsal's steps, each ticked as it is announced; collapses to one expandable line once finished. */
function Checklist({ steps, run }: { readonly steps: readonly string[]; readonly run: Flow }) {
  const current = run.kind === "busy" ? run.step : run.kind === "rehearsed" ? null : (steps.at(-1) ?? null);
  const at = current === null ? REHEARSAL_STEPS.size : [...REHEARSAL_STEPS.keys()].indexOf(current);
  const list = (
    <ol className="jsteps" aria-label="Rehearsal steps" aria-live="polite">
      {[...REHEARSAL_STEPS].map(([key, text], i) => {
        const state = i < at ? "done" : i > at ? "pending" : run.kind === "failed" ? "failed" : "active";
        return (
          <li key={key} data-state={state}>
            <span className="ind">
              {state === "done" ? <Check size={13} strokeWidth={2.6} /> : state === "failed" ? <AlertTriangle size={13} /> : state === "active" ? <span className="spinner" /> : null}
            </span>
            <span>{text}</span>
          </li>
        );
      })}
    </ol>
  );
  if (run.kind === "rehearsed") {
    return (
      <details className="jsteps-done">
        <summary>
          <Check size={14} strokeWidth={2.6} aria-hidden="true" />
          <span>{REHEARSAL_STEPS.size} of {REHEARSAL_STEPS.size} rehearsal steps completed</span>
        </summary>
        {list}
      </details>
    );
  }
  return list;
}

/** An account's part in the order, as far as the crafted deposit names it. */
function roleOf(address: string, wallet: string | null, crafted: Crafted): string {
  if (address === wallet) return "Your wallet";
  if (address === crafted.inputTokenAccount) return "The order's account in Jupiter's vault";
  if (address === crafted.outputTokenAccount) return "The order's account for the token bought";
  if (address === crafted.receiverAddress) return "Jupiter's vault";
  return shortId(address);
}

/** One change as the lines it shows: each a signed amount, marked when the account loses. */
function linesOf(change: BalanceChange): { readonly text: string; readonly negative: boolean }[] {
  const signed = (units: bigint, text: string) => ({ text: `${units < 0n ? MINUS : "+"}${text}`, negative: units < 0n });
  const lamports = BigInt(change.lamports);
  const out = lamports === 0n ? [] : [signed(lamports, solText(lamports < 0n ? -lamports : lamports))];
  if (change.token !== null) {
    const units = BigInt(change.token.units);
    const size = units < 0n ? -units : units;
    const amount = change.token.mint === USDC_MINT ? usdcText(size) : change.token.mint === SOL_MINT ? solText(size) : `${size} units of ${shortId(change.token.mint)}`;
    out.push(signed(units, amount));
  }
  return out;
}

/** What Solana said when it ran the signed deposit: why it would fail, or what it would change. */
function Outcome({
  outcome,
  wallet,
  crafted,
  order,
}: {
  readonly outcome: SimulationOutcome;
  readonly wallet: string | null;
  readonly crafted: Crafted;
  readonly order: JupiterOrder;
}) {
  const failed = outcome.result === "would_fail";
  return (
    <div className={failed ? "jsim fail" : "jsim ok"} role="status">
      <h3>{failed ? "Would fail" : "Would succeed"}</h3>
      {failed ? (
        <p>{outcome.explanation}</p>
      ) : (
        <>
          <p>What this deposit would change.</p>
          <dl className="jchg">
            {outcome.changes.map((change) => (
              <div key={change.address}>
                <dt>{roleOf(change.address, wallet, crafted)}</dt>
                <dd>
                  {linesOf(change).map((line) => (
                    <span key={line.text} className={line.negative ? "jneg" : "jpos"}>{line.text}</span>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <p className="jtrigger-note">{triggerLaterLine(order)}</p>
      <dl className="facts">
        {outcome.computeUnits > 0 && <div><dt>Compute units</dt><dd>{int(outcome.computeUnits)}</dd></div>}
        {outcome.fee !== null && <div><dt>Network fee</dt><dd>{solText(BigInt(outcome.fee))}</dd></div>}
      </dl>
      {failed && (
        <details className="jlogs">
          <summary>Solana error details</summary>
          <pre>{JSON.stringify(outcome.error, null, 2)}</pre>
        </details>
      )}
      {outcome.logs.length > 0 && (
        <details className="jlogs">
          <summary>Solana's log</summary>
          <pre>{outcome.logs.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}

export function JupiterDrawer({ result, jupiter, sourceKind, onClose }: Props) {
  const drawerRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);
  const closeTimer = useRef<number | null>(null);
  const session = useRef<{ readonly address: string; readonly session: Session } | null>(null);
  const wallet = useWallet();
  const [open, setOpen] = useState(false);
  const [flowAttempt, setFlowAttempt] = useState(0);
  const [chosen, setChosen] = useState<JupiterFlow | { readonly kind: "loading" }>({ kind: "loading" });
  const [mockAsked, setMockAsked] = useState(false);
  const [steps, setSteps] = useState<readonly string[]>([]);
  const [run, setRun] = useState<Flow>({ kind: "ready" });
  const mint = result.token.address;
  const lastPrice = result.candles.at(-1)?.[4] ?? result.token.priceUsd;

  const handleClose = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    setOpen(false);
    const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      onClose();
      return;
    }
    closeTimer.current = window.setTimeout(onClose, DRAWER_TRANSITION_MS);
  }, [onClose]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => setOpen(true));
    closeRef.current?.focus();
    return () => {
      cancelAnimationFrame(raf);
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
      previousFocus?.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        handleClose();
        return;
      }
      if (e.key !== "Tab") return;
      const drawer = drawerRef.current;
      if (!drawer) return;
      const focusables = Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null && !el.hasAttribute("disabled"),
      );
      if (focusables.length === 0) {
        e.preventDefault();
        drawer.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !(active instanceof Node) || !drawer.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !(active instanceof Node) || !drawer.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleClose]);

  useEffect(() => {
    if (lastPrice === null) {
      setChosen({ kind: "blocked", message: "This run has no price to place the order from." });
      return;
    }
    let stale = false;
    setChosen({ kind: "loading" });
    void chooseFlow({ sourceKind, api, mint, lastPrice }).then((f) => { if (!stale) setChosen(f); });
    return () => { stale = true; };
  }, [sourceKind, mint, lastPrice, flowAttempt]);
  const sym = result.token.symbol;
  const connected = wallet.status === "connected" ? wallet : null;
  const signer = useMemo(() => (connected === null ? null : signerOf(connected.account)), [connected]);
  // A rehearsal server lets a visitor with no wallet play the order on the mock instead, until a wallet connects.
  let flow = chosen;
  if (chosen.kind === "rehearsal" && mockAsked && connected === null) flow = mockFlow(mint, chosen.market, "server");
  const mock = flow.kind === "mock" ? flow : null;
  const rehearsal = flow.kind === "rehearsal";
  const now = flow.kind === "live" || flow.kind === "rehearsal" || flow.kind === "mock" ? flow.market : null;
  const market = useMemo(() => (now ? { ...now, pool: result.token.pool } : null), [now, result.token.pool]);
  const ticket = useMemo(() => (market ? ticketFor(jupiter.order, jupiter.size, market, Date.now()) : null), [jupiter, market]);
  const liveCautions = useMemo(() => (ticket && market ? ticketCautions(ticket, jupiter.size, market) : []), [ticket, jupiter.size, market]);
  const cautions = [...jupiter.cautions, ...liveCautions];
  const placed = run.kind === "ready" || run.kind === "rehearsed" ? null : run.placed;
  const busy = run.kind === "busy";
  const party: Party | null = mock
    ? { api: mock.mock.api, signer: mock.mock.signer, address: mock.mock.address }
    : now !== null && connected !== null && signer !== null
      ? { api, signer, address: connected.account.address }
      : null;

  /** Records a step as it starts, for the busy line and the rehearsal's checklist. */
  const announce = (placedOrder: PlacedOrder | null) => (step: string) => {
    setSteps((done) => (done.includes(step) ? done : [...done, step]));
    setRun({ kind: "busy", step, placed: placedOrder });
  };

  /** Signs in when there is no fresh session for this wallet, then runs the step with the access token. */
  const withSession = async <T,>(p: Party, placedOrder: PlacedOrder | null, step: (s: Steps) => Promise<T>): Promise<T> => {
    const onStep = announce(placedOrder);
    const current = session.current;
    let token = current && current.address === p.address && Date.parse(current.session.expiresAt) - Date.now() > SIGN_IN_MARGIN_MS ? current.session.accessToken : null;
    if (token === null) {
      onStep(SIGN_IN);
      const fresh = await signIn(p.api, p.signer, p.address);
      session.current = { address: p.address, session: fresh };
      token = fresh.accessToken;
    }
    return step({ ...p, token, onStep });
  };

  const failed = (e: unknown, placedOrder: PlacedOrder | null) => {
    // A lapsed or refused token signs in again on the next try.
    if (e instanceof JupiterFailure && e.status === 401) session.current = null;
    setRun({ kind: "failed", message: e instanceof Error ? e.message : "The order could not be placed.", placed: placedOrder });
  };

  const sign = async () => {
    if (party === null || ticket === null) return;
    setSteps([]);
    try {
      if (rehearsal) {
        const done = await withSession(party, null, (s) => rehearse(s, ticket, simulate));
        setRun({ kind: "rehearsed", crafted: done.crafted, checked: done.checked, outcome: done.outcome });
        return;
      }
      const done = await withSession(party, null, (s) =>
        place(s, ticket).then((p) => ({ family: ticket.family, id: p.id, deposit: p.txSignature, confirming: p.depositConfirmed === false, mint: ticket.order.inputMint })),
      );
      setRun({ kind: "placed", placed: done });
    } catch (e) {
      failed(e, null);
    }
  };

  const cancelOrder = async (placedOrder: PlacedOrder) => {
    if (party === null) return;
    try {
      const done = await withSession(party, placedOrder, (s) => cancel(s, placedOrder.family, placedOrder.id, placedOrder.mint));
      setRun({ kind: "cancelled", placed: placedOrder, withdrawal: done.txSignature });
    } catch (e) {
      failed(e, placedOrder);
    }
  };

  const rehearsed = run.kind === "rehearsed";
  const canSign = party !== null && ticket !== null && cautions.length === 0 && !busy && placed === null && !rehearsed;
  const walletFailed = wallet.status === "error" && mock === null;
  const failure = walletFailed ? wallet.message : run.kind === "failed" ? run.message : null;
  const leftOutText = jupiter.leftOut.length > 0 ? jupiter.leftOut.join(", ") : null;

  const retryFailure = () => {
    if (walletFailed) {
      void wallet.connect();
      return;
    }
    if (run.kind === "failed" && run.placed !== null) {
      void cancelOrder(run.placed);
      return;
    }
    void sign();
  };

  return (
    <>
      <div className="scrim" data-open={open ? "true" : "false"} onClick={handleClose} aria-hidden="true" />
      <aside
        ref={drawerRef}
        className="drawer"
        data-open={open ? "true" : "false"}
        role="dialog"
        aria-modal="true"
        aria-labelledby="jtitle"
        tabIndex={-1}
      >
        <div className="dhead">
          <div className="dhead-title">
            <h2 id="jtitle">Trade on Jupiter</h2>
            {rehearsal && <span className="jbadge" title="Your wallet signs the real deposit and Solana simulates it. Nothing is sent.">Rehearsal · nothing sent</span>}
            {mock && <span className="jbadge" title="Mock order in this page. Nothing is sent to Jupiter or your wallet.">Mock · nothing sent</span>}
          </div>
          <button type="button" className="dclose" onClick={handleClose} aria-label="Close" ref={closeRef}><X size={15} /></button>
        </div>
        {flow.kind === "live" && <p className="jnote warn" role="status"><AlertTriangle size={15} />This is a real order on Solana mainnet. Signing sends real money from your wallet.</p>}
        <section className="jorder">
          <div className="eyebrow">{orderKindText(jupiter.order)}</div>
          <OrderRows order={jupiter.order} size={jupiter.size} symbol={sym} nowUsd={now ? now.tokenUsd : null} />
        </section>
        {leftOutText !== null && (
          <div className="jcallout" role="note">
            <AlertTriangle size={15} aria-hidden="true" />
            <div>
              <b>Left out of this order</b>
              <p>{leftOutText[0]!.toUpperCase() + leftOutText.slice(1)}.</p>
            </div>
          </div>
        )}
        <dl className="facts">
          <div><dt>Size</dt><dd>{sizeText(jupiter.size)}</dd></div>
          {ticket?.family === "price" && "slippageBps" in ticket.order && ticket.order.slippageBps !== undefined && (
            <div><dt>Slippage</dt><dd>{Number((ticket.order.slippageBps / 100).toFixed(2))}% max</dd></div>
          )}
          {jupiter.order.kind !== "dca" && <div><dt>Expires</dt><dd>{EXPIRY_DAYS} days after you sign</dd></div>}
          {!mock && <div><dt>Network</dt><dd>Solana mainnet</dd></div>}
        </dl>
        {cautions.map((c) => (<p key={c} className="jnote warn"><AlertTriangle size={15} />{c}</p>))}
        {flow.kind === "loading" && <p className="jstate" role="status"><span className="spinner" /><span>Asking Jupiter for a price</span></p>}
        {flow.kind === "blocked" && (
          <div className="jnote warn jblocked" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{flow.message}</span>
            {lastPrice !== null && (
              <button type="button" className="jretry" onClick={() => setFlowAttempt((n) => n + 1)}>Retry</button>
            )}
          </div>
        )}
        {rehearsal && steps.length > 0 && <Checklist steps={steps} run={run} />}
        {rehearsed && (
          <>
            <p className="jnote ok" role="status"><Check size={15} />{run.checked}</p>
            <Outcome
              outcome={run.outcome}
              wallet={connected === null ? null : connected.account.address}
              crafted={run.crafted}
              order={jupiter.order}
            />
          </>
        )}
        {busy && !rehearsal && <p className="jstate" role="status"><span className="spinner" /><span>{run.step}…</span></p>}
        {placed && (
          <div className="signed">
            <div className="ok-line">
              <Check size={14} />
              {mock
                ? <span>Mock order {placed.id} signed.</span>
                : <span>{placed.confirming ? `Order ${shortId(placed.id)} is placed. Its deposit is still confirming.` : `Order ${shortId(placed.id)} is live on Jupiter.`} <a href={placed.family === "dca" ? "https://jup.ag/recurring" : "https://jup.ag/limit"} target="_blank" rel="noreferrer">See it on jup.ag</a> · <a href={solscan(placed.deposit)} target="_blank" rel="noreferrer">Deposit on Solscan</a></span>}
            </div>
            {run.kind === "cancelled"
              ? (
                <div className="ok-line">
                  <Check size={14} />
                  {mock ? <span>Mock order cancelled.</span> : <span>Cancelled. The vault returned the rest to your wallet. <a href={solscan(run.withdrawal)} target="_blank" rel="noreferrer">Withdrawal on Solscan</a></span>}
                </div>
              )
              : <button type="button" className="btn" disabled={busy} onClick={() => void cancelOrder(placed)}>Cancel {mock ? "mock " : ""}order</button>}
          </div>
        )}
        <div className="dfoot">
          {failure !== null && (
            <div className="jfail" role="alert">
              <p className="tweakerr">{failure}</p>
              {!busy && (walletFailed || run.kind === "failed") && (
                <button type="button" className="jretry" onClick={retryFailure}>Retry</button>
              )}
            </div>
          )}
          {rehearsal && connected === null && !mockAsked && (
            <button type="button" className="btn quiet jmock" onClick={() => setMockAsked(true)}>Try with a mock wallet</button>
          )}
          <div className="jbtns">
            {mock ? (
              <span className="jstate"><Orbit size={14} /><span>Mock wallet</span></span>
            ) : connected !== null ? (
              <span className="jstate ok"><Check size={14} /><span>{connected.wallet.name} · {shortId(connected.account.address)}</span></span>
            ) : (
              <WalletConnect className="btn" />
            )}
            {rehearsed ? (
              <button type="button" className="btn" onClick={() => { setSteps([]); setRun({ kind: "ready" }); }}>
                Rehearse again
              </button>
            ) : (
              <button type="button" className="btn primary" disabled={!canSign} onClick={() => void sign()}>
                {placed ? (mock ? "Mock order placed" : "Order placed") : rehearsal ? "Sign and simulate" : mock ? "Sign mock order" : "Sign and place"}
              </button>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
