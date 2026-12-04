import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { tooManyTrades, type TopTrader, type TopTraders, type WalletLookup } from "../../../src/core/api";
import { compactUsd, shortId, usdWholeAmount } from "../../../src/core/format";
import type { RunResult, TokenCandidate } from "../../../src/core/result";
import { COPY_CASH, MINUTE_MAX_DAYS, NOTHING_TO_COPY, type CopyAsk, type CopyPlan, type CopyWindow } from "../../../src/core/strategy";
import { isWalletAddress } from "../../../src/parse";
import type { DataSource } from "../data/source";
import { useDebounced } from "../useDebounced";
import { useResource, type Resource } from "../useResource";
import { dayShort, int, MINUS, plural } from "../text";
import { Disc, TokenBlock } from "./TokenBlock";

const DAY_MS = 86_400_000;
const PERIODS = [7, 14, 30] as const;
const BACKTEST = "This is a backtest. GeckoStrategy can't follow a wallet live.";
const SIZING = `It starts with ${usdWholeAmount(COPY_CASH.amount)}. Each buy spends all the cash and each sell sells the whole position.`;
/** How the top-trader list is ordered, in one line. */
const TRADER_ORDER = "People with a recent buy first, then the rest, most profit first in each.";
const TRADER_RECORD = "A wallet's profit is its own record. Your copy fills later, after fees and impact, so it will differ.";

/** The last `days` whole UTC days, today included. */
export function windowOf(days: number, now: Date): CopyWindow {
  const to = now.toISOString().slice(0, 10);
  return { from: new Date(Date.parse(to) - (days - 1) * DAY_MS).toISOString().slice(0, 10), to };
}

/** The shortest period whose window holds a swap at `ms`, so a copy started from a row reads it. */
export function periodFor(ms: number, now: Date): number {
  return PERIODS.find((d) => Date.parse(`${windowOf(d, now).from}T00:00:00Z`) <= ms) ?? PERIODS[2];
}

const dayOf = (date: string) => dayShort(Date.parse(`${date}T00:00:00Z`));

/** A copy fills on minute bars when its window is short enough for minute candles, as the server decides. */
const minuteFills = (window: CopyWindow) => (Date.parse(window.to) - Date.parse(window.from)) / DAY_MS + 1 <= MINUTE_MAX_DAYS;

/** What the read found and how the copy differs from the wallet, one plain sentence each. `filled` is how many of the copied swaps the copy replayed, and `timing` the bars its fills used. */
export function copyLines(copy: CopyPlan, filled?: number, timing: "minute" | "hour" = minuteFills(copy.window) ? "minute" : "hour"): string[] {
  const { read } = copy;
  const readLine = read.cut
    ? `Read the first ${plural(read.copied, "swap")} and skipped ${read.skippedPairs} that were between two other tokens. The wallet traded more than the cap allows, so later ones were left out.`
    : `Read ${plural(read.copied, "swap")} and skipped ${read.skippedPairs} that were between two other tokens.`;
  const lines = [filled === undefined || filled === read.copied ? readLine : `${readLine} The copy filled ${int(filled)} of them.`];
  if (read.first !== null && read.last !== null) lines.push(`The swaps read run from ${dayShort(read.first)} to ${dayShort(read.last)}.`);
  if (read.skippedCurve > 0) lines.push(`Skipped ${plural(read.skippedCurve, "more swap")} on the pump.fun bonding curve, which has no candles to fill on.`);
  lines.push(`A copy fills at the next ${timing}'s open, so its price differs from the wallet's.`, SIZING, BACKTEST);
  return lines;
}

/** What the card reads off a finished copy: when it ran and the bars its fills used. A whole RunResult satisfies it. */
export interface CopyRunView {
  readonly period: { readonly from: number; readonly to: number };
  readonly trades: readonly { readonly buys: readonly { readonly timing: string }[]; readonly sells: readonly { readonly timing: string }[] }[];
}

/**
 * The span and the bars a copy's card names. A finished run starts when its pool's candles start, which can be later
 * than the window asked for, and fills on the bars the server loaded, so the card reads both off the run. While the
 * run is still loading it says what was asked for.
 */
export function copyFacts(ask: CopyAsk, result: CopyRunView | null): { readonly from: string; readonly to: string; readonly timing: "minute" | "hour" } {
  const asked = { from: ask.window.from, to: ask.window.to, timing: minuteFills(ask.window) ? ("minute" as const) : ("hour" as const) };
  if (result === null) return asked;
  const firstFill = result.trades.flatMap((t) => [...t.buys, ...t.sells])[0];
  const timing = firstFill === undefined ? asked.timing : firstFill.timing === "hour" ? "hour" : "minute";
  return { from: new Date(result.period.from).toISOString().slice(0, 10), to: new Date(result.period.to).toISOString().slice(0, 10), timing };
}

/** How many copied swaps the copy replayed: every buy and sell it made, and every order the pool refused. */
const filledOf = (result: RunResult): number => result.trades.reduce((n, t) => n + t.buys.length + t.sells.length, 0) + result.skips.length;

type Lookup =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly data: WalletLookup };

/** What the top-trader entry holds: nothing asked yet, or the answer for one token. */
type Traders =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly token: TokenCandidate }
  | { readonly status: "error"; readonly token: TokenCandidate; readonly message: string }
  /** CoinGecko has no ranking for the token. `reason` says so. */
  | { readonly status: "none"; readonly token: TokenCandidate; readonly reason: string }
  | { readonly status: "listed"; readonly token: TokenCandidate; readonly data: TopTraders };

interface FormProps {
  readonly source: DataSource;
  readonly now: Date;
  /** The wallet a "Copy <address>" idea named, already filled in. Null when the form opened from its link. */
  readonly initialWallet: string | null;
  readonly onRun: (ask: CopyAsk) => void;
  readonly onBack: () => void;
}

/** One small form: the wallet, the period and the token, which defaults to the one the wallet traded most. A trader with no address starts from a token's top traders. */
export function CopyForm({ source, now, initialWallet, onRun, onBack }: FormProps) {
  const [wallet, setWallet] = useState(initialWallet ?? "");
  const [days, setDays] = useState<number>(PERIODS[0]);
  const [picked, setPicked] = useState<string | null>(null);
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
  const [tokenText, setTokenText] = useState("");
  const [pool, setPool] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [traders, setTraders] = useState<Traders>({ status: "idle" });
  const ask = useRef<AbortController | null>(null);
  const walletField = useRef<HTMLInputElement>(null);
  const address = useDebounced(wallet.trim(), 300);
  const window = useMemo(() => windowOf(days, now), [days, now]);
  const valid = isWalletAddress(address);

  useEffect(() => {
    if (!valid) {
      setLookup({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    setLookup({ status: "loading" });
    source.lookupWallet(address, window, controller.signal).then(
      (data) => setLookup({ status: "ready", data }),
      (error: unknown) => {
        if (!controller.signal.aborted) setLookup({ status: "error", message: error instanceof Error ? error.message : "The wallet could not be read." });
      },
    );
    return () => controller.abort();
  }, [source, address, window, valid]);

  const tokens = lookup.status === "ready" ? lookup.data.tokens : [];
  const token = tokens.find((t) => t.address === picked) ?? tokens[0] ?? null;
  const typed = wallet.trim();

  const typedToken = tokenText.trim();
  const searchFor = useDebounced(typedToken, 300);
  const found = useResource((): Promise<readonly TokenCandidate[]> => (searchFor === "" ? Promise.resolve([]) : source.searchTokens(searchFor)), [searchFor, source]);
  // Until the search catches up with what was typed, the token is still being looked up.
  const candidates: Resource<readonly TokenCandidate[]> = searchFor === typedToken ? found : { status: "loading", retry: found.retry };
  const entry = candidates.status === "ready" ? (candidates.data.find((k) => k.pool.address === pool) ?? candidates.data[0] ?? null) : null;
  const listed = traders.status === "listed" ? traders : null;

  /** Asks for a token's top traders. A later ask, or a different token picked, stops this one. */
  const showTraders = async (chosen: TokenCandidate): Promise<void> => {
    ask.current?.abort();
    const controller = new AbortController();
    ask.current = controller;
    setTraders({ status: "loading", token: chosen });
    try {
      const data = await source.topTraders(chosen.address, controller.signal);
      if (!controller.signal.aborted) setTraders(data.traders.length === 0 ? { status: "none", token: chosen, reason: data.source } : { status: "listed", token: chosen, data });
    } catch (error: unknown) {
      if (!controller.signal.aborted) setTraders({ status: "error", token: chosen, message: error instanceof Error ? error.message : "The token's top traders could not be read." });
    }
  };
  useEffect(() => () => { ask.current?.abort(); }, []);
  const closeTraders = () => {
    ask.current?.abort();
    setTraders({ status: "idle" });
  };
  const typeToken = (text: string) => {
    closeTraders();
    setTokenText(text);
  };
  /**
   * Starts a copy from a row of the list. The wallet is filled and the list's token chosen. The period is the shortest
   * that holds the wallet's newest buy, so the copy reads it. The token pick follows as for any address.
   */
  const copyTrader = (trader: TopTrader, chosen: TokenCandidate) => {
    closeTraders();
    setTokenText("");
    setPool(null);
    setPickerOpen(false);
    setPicked(chosen.address);
    const lastBuy = trader.last30d?.lastBuy ?? null;
    if (lastBuy !== null) setDays(periodFor(lastBuy, now));
    setWallet(trader.address);
    walletField.current?.focus({ preventScroll: true });
    walletField.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  return (
    <section className="card copy-form" aria-label="Copy a wallet">
      <button type="button" className="copy-back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" />Back
      </button>
      <h2 className="copy-title">Copy a wallet</h2>
      <p className="copy-lede">See what copying a Solana wallet's swaps would have made, after fees and price impact.</p>
      <label className="field-label" htmlFor="copy-wallet">Wallet</label>
      <input
        ref={walletField}
        id="copy-wallet"
        className="tok-input copy-wallet"
        value={wallet}
        placeholder="Paste a Solana wallet address"
        spellCheck={false}
        autoComplete="off"
        autoFocus
        onChange={(e) => setWallet(e.target.value)}
      />
      {typed !== "" && !isWalletAddress(typed) && <p className="copy-status bad">That isn't a Solana wallet address.</p>}
      {/* The token is the other way in, so it shows while the wallet box is empty. */}
      {typed === "" && (
        <>
          <label className="field-label copy-label" htmlFor="copy-entry">Or start from a token's top traders</label>
          {listed !== null ? (
            <TraderList entry={listed.token} data={listed.data} onChange={closeTraders} onCopy={(trader) => copyTrader(trader, listed.token)} />
          ) : (
            <>
              <input
                id="copy-entry"
                className="tok-input"
                value={tokenText}
                placeholder="Symbol, name or mint"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={(e) => typeToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && entry !== null) void showTraders(entry);
                }}
              />
              {typedToken !== "" && (
                <TokenBlock
                  token={typedToken}
                  candidates={candidates}
                  pool={pool}
                  pickerOpen={pickerOpen}
                  locked={false}
                  examples={source.examples}
                  kind={source.kind}
                  now={now}
                  onPool={(address) => {
                    closeTraders();
                    setPool(address);
                  }}
                  onPicker={setPickerOpen}
                  onSwap={typeToken}
                />
              )}
              {entry !== null && (
                <button type="button" className="btn copy-ask" disabled={traders.status === "loading"} onClick={() => void showTraders(entry)}>
                  See {entry.symbol}'s top traders
                </button>
              )}
              {traders.status === "loading" && (
                <p className="copy-status loading" role="status"><span className="spinner" aria-hidden="true" />Reading {traders.token.symbol}'s top traders</p>
              )}
              {traders.status === "error" && <p className="copy-status bad" role="alert">{traders.message}</p>}
              {traders.status === "none" && <p className="copy-status" role="status">{traders.reason}</p>}
            </>
          )}
        </>
      )}
      <div className="field-label copy-label">Period</div>
      <div className="copy-periods" role="group" aria-label="Period">
        {PERIODS.map((d) => (
          <button key={d} type="button" className="copy-period" aria-pressed={d === days} onClick={() => setDays(d)}>
            Last {d} days
          </button>
        ))}
      </div>
      <p className="copy-hint">{dayOf(window.from)} to {dayOf(window.to)}, filled on {minuteFills(window) ? "minute" : "hourly"} candles.</p>
      <label className="field-label copy-label" htmlFor="copy-token">Token</label>
      {lookup.status === "ready" && token !== null ? (
        <div className="copy-token">
          <Disc image={token.image} symbol={token.symbol} size="sm" />
          <select id="copy-token" className="copy-select" value={token.address} onChange={(e) => setPicked(e.target.value)}>
            {tokens.map((t) => (
              <option key={t.address} value={t.address}>
                {t.symbol} · {plural(t.copied, "swap")} · {compactUsd(t.volumeUsd)} traded
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className="copy-token empty">
          {lookup.status === "loading" ? <><span className="spinner" aria-hidden="true" />Reading the wallet's swaps</> : lookup.status === "ready" ? "No token to copy" : "The token the wallet traded most, once it's read"}
        </div>
      )}
      {lookup.status === "error" && <p className="copy-status bad" role="alert">{lookup.message}</p>}
      {lookup.status === "ready" && lookup.data.tokens.length === 0 && <p className="copy-status" role="status">{NOTHING_TO_COPY}</p>}
      {lookup.status === "ready" && lookup.data.tokens.length > 0 && (
        <p className="copy-status" role="status">
          Read {plural(lookup.data.transactions, "swap")}
          {lookup.data.first !== null && lookup.data.last !== null && <> from {dayShort(lookup.data.first)} to {dayShort(lookup.data.last)}</>}.
          {lookup.data.cut && " The wallet traded more than the cap allows, so only its first swaps are read."}
        </p>
      )}
      <div className="copy-actions">
        <button type="button" className="btn primary" disabled={token === null} onClick={() => token !== null && onRun({ wallet: address, window, token: token.address })}>
          Copy {token === null ? "the wallet" : token.symbol}
        </button>
      </div>
      <p className="copy-foot">{SIZING} {BACKTEST}</p>
    </section>
  );
}

interface ListProps {
  /** The token whose traders the list holds. */
  readonly entry: TokenCandidate;
  readonly data: TopTraders;
  /** Back to picking a token. */
  readonly onChange: () => void;
  readonly onCopy: (trader: TopTrader) => void;
}

/**
 * The first and last of a list's rows that are in view, counting from 1. A row less than half in view does not count, so
 * the sliver of a row at the list's edge never does.
 */
function rowsInList(list: HTMLUListElement): [number, number] {
  const box = list.getBoundingClientRect();
  const rows = Array.from(list.children);
  const shown = rows.filter((row) => {
    const r = row.getBoundingClientRect();
    return Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) > r.height / 2;
  });
  return shown.length === 0 ? [0, 0] : [rows.indexOf(shown[0]!) + 1, rows.indexOf(shown.at(-1)!) + 1];
}

/** What `rowsInList` reads off a list, kept current while the list scrolls, resizes or changes its rows. */
function useRowsInList(list: RefObject<HTMLUListElement | null>, rows: number): [number, number] {
  const [shown, setShown] = useState<[number, number]>([1, rows]);
  useLayoutEffect(() => {
    const ul = list.current;
    if (ul === null) return;
    const measure = () => {
      const next = rowsInList(ul);
      setShown((prev) => (prev[0] === next[0] && prev[1] === next[1] ? prev : next));
    };
    measure();
    ul.addEventListener("scroll", measure, { passive: true });
    // The list's height follows the window's, and a wider or narrower list wraps its rows differently.
    const size = new ResizeObserver(measure);
    size.observe(ul);
    return () => {
      ul.removeEventListener("scroll", measure);
      size.disconnect();
    };
  }, [list, rows]);
  return shown;
}

/** A token's top traders as the trader reads them: whose wallets, what each made by itself, how much each traded, whether the last 30 days hold anything to copy, and a Copy that starts from it. */
function TraderList({ entry, data, onChange, onCopy }: ListProps) {
  // People who bought are the rows a copy can start from. When none of the ones read has a buy there, the list says so.
  const people = data.traders.filter((t) => !t.bot && t.buys > 0);
  const read = people.filter((t) => t.last30d !== null);
  const who = read.length === people.length ? "these people" : `the ${read.length} people checked`;
  const idle =
    read.length === 0 || read.some((t) => (t.last30d?.buys ?? 0) > 0)
      ? null
      : read.every((t) => t.last30d?.count === 0)
        ? `None of ${who} traded this token in the last 30 days.`
        : `Nothing to copy from ${who} in the last 30 days.`;
  const total = data.traders.length;
  const list = useRef<HTMLUListElement>(null);
  const [first, last] = useRowsInList(list, total);
  return (
    <section className="copy-traders" aria-label={`Top traders of ${entry.symbol}`}>
      <div className="traders-head">
        <Disc image={entry.image} symbol={entry.symbol} size="lg" />
        <div className="ttext">
          <div className="tname">{entry.symbol} <span className="tk">{entry.name}</span></div>
          <div className="tmeta">{first === 1 && last === total ? plural(total, "wallet") : `Showing ${first} to ${last} of ${total} wallets.${last < total ? " Scroll for more." : ""}`}</div>
        </div>
        <button type="button" className="traders-change" onClick={onChange}>Change</button>
      </div>
      <p className="traders-note">{data.source}</p>
      <p className="traders-note">{TRADER_ORDER}</p>
      <ul className="traders" ref={list}>
        {data.traders.map((t) => (
          <TraderRow key={t.address} trader={t} symbol={entry.symbol} onCopy={onCopy} />
        ))}
      </ul>
      {idle !== null && <p className="traders-idle">{idle}</p>}
      <p className="traders-foot">{TRADER_RECORD}</p>
    </section>
  );
}

/** A signed profit, shortened: "+$10.6M", "+$1,235" or "−$412k". */
const signedCompact = (x: number): string => `${x < 0 ? MINUS : "+"}${Math.abs(x) < 1e4 ? usdWholeAmount(Math.abs(x)) : compactUsd(Math.abs(x))}`;

/** What the wallet did with the token in the last 30 days, in one phrase. Null when its last 30 days were not read. */
function recentText(trader: TopTrader, symbol: string): string | null {
  const recent = trader.last30d;
  if (recent === null) return trader.bot || trader.buys === 0 ? null : "Activity not checked";
  if (recent.count === 0) return `No ${symbol} swaps in the last 30 days`;
  if (recent.buys === 0) return `No ${symbol} buy a copy can follow in the last 30 days`;
  return `Traded ${symbol} ${recent.more ? "at least " : ""}${int(recent.count)} ${recent.count === 1 ? "time" : "times"} in the last 30 days`;
}

/**
 * One wallet. A wallet that never bought has no swap a copy could follow, so its row has no Copy. One with nothing to
 * copy from the last 30 days keeps a secondary Copy.
 */
function TraderRow({ trader, symbol, onCopy }: { readonly trader: TopTrader; readonly symbol: string; readonly onCopy: (trader: TopTrader) => void }) {
  const bought = trader.buys > 0;
  const tooMany = tooManyTrades(trader);
  const active = (trader.last30d?.buys ?? 0) > 0;
  const recent = recentText(trader, symbol);
  return (
    <li className="trader">
      <span className="trader-who">
        <span className="trader-addr">{shortId(trader.address)}</span>
        {trader.label !== null && <span className="trader-label">{trader.label}</span>}
        {trader.bot && <span className="tag">Looks automated</span>}
      </span>
      <span className={trader.realizedPnlUsd < 0 ? "trader-pnl loss" : "trader-pnl gain"}>{signedCompact(trader.realizedPnlUsd)}</span>
      {bought && (
        <button type="button" className={active && !tooMany ? "btn primary trader-btn" : "btn trader-btn"} aria-label={`Copy ${shortId(trader.address)}`} onClick={() => onCopy(trader)}>
          Copy
        </button>
      )}
      <span className="trader-meta">
        {plural(trader.buys, "buy")} · {plural(trader.sells, "sell")}
        {recent !== null && (
          <>
            {" · "}
            <span className={active ? "trader-note" : undefined}>{recent}</span>
          </>
        )}
        {tooMany && (
          <>
            {" · "}
            <span className="trader-note">Too many trades to copy in full</span>
          </>
        )}
        {!bought && (
          <>
            {" · "}
            <span className="trader-note">Only sold, so a copy has nothing to follow</span>
          </>
        )}
      </span>
    </li>
  );
}

interface CardProps {
  readonly ask: CopyAsk;
  /** The finished copy, or null while it runs. */
  readonly result: RunResult | null;
  readonly compact: boolean;
}

/** The left card of a copy: whose swaps, which token, and what the copy could and couldn't repeat. */
export function CopyCard({ ask, result, compact }: CardProps) {
  const plan = result !== null && result.plan.kind === "copy" ? result.plan.copy : null;
  const facts = copyFacts(ask, result);
  const lines = plan === null ? [`A copy fills at the next ${facts.timing}'s open, so its price differs from the wallet's.`, SIZING, BACKTEST] : copyLines(plan, result === null ? undefined : filledOf(result), facts.timing);
  return (
    <section className={compact ? "card copy-card compact" : "card copy-card"} aria-label={`Copy of ${shortId(ask.wallet)}`}>
      <h2 className="copy-name">Copy of <span className="copy-addr">{shortId(ask.wallet)}</span></h2>
      <div className="tokrow copy-tok">
        <Disc image={result?.token.image ?? null} symbol={result?.token.symbol ?? "?"} size="lg" />
        <div className="ttext">
          <div className="tname">{result === null ? shortId(ask.token) : <>{result.token.symbol} <span className="tk">{result.token.name}</span></>}</div>
          <div className="tmeta">{result === null ? "Finding the token's pool" : `priced from ${result.token.pool.name}`}</div>
        </div>
      </div>
      <ol className="rules">
        {lines.map((line) => (
          <li key={line} className="rule meta">
            <span className="glyph meta" aria-hidden="true"><ChevronRight size={13} strokeWidth={2.6} /></span>
            <div className="rtext">{line}</div>
          </li>
        ))}
      </ol>
      <div className="card-meta">
        <span className="def">{dayOf(facts.from)} to {dayOf(facts.to)}</span>
        <span className="def">{facts.timing === "minute" ? "Minute" : "Hourly"}</span>
      </div>
    </section>
  );
}
