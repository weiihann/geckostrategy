import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import type { WalletLookup } from "../../../src/core/api";
import { compactUsd, shortId, usdWholeAmount } from "../../../src/core/format";
import type { RunResult } from "../../../src/core/result";
import { COPY_CASH, MINUTE_MAX_DAYS, NOTHING_TO_COPY, type CopyAsk, type CopyPlan, type CopyWindow } from "../../../src/core/strategy";
import { isWalletAddress } from "../../../src/parse";
import type { DataSource } from "../data/source";
import { useDebounced } from "../useDebounced";
import { dayShort, plural } from "../text";
import { Disc } from "./TokenBlock";

const DAY_MS = 86_400_000;
const PERIODS = [7, 14, 30] as const;
const BACKTEST = "This is a backtest. GeckoStrategy can't follow a wallet live.";
const SIZING = `It starts with ${usdWholeAmount(COPY_CASH.amount)}. Each buy spends all the cash and each sell sells the whole position.`;

/** The last `days` whole UTC days, today included. */
export function windowOf(days: number, now: Date): CopyWindow {
  const to = now.toISOString().slice(0, 10);
  return { from: new Date(Date.parse(to) - (days - 1) * DAY_MS).toISOString().slice(0, 10), to };
}

const dayOf = (date: string) => dayShort(Date.parse(`${date}T00:00:00Z`));

/** A copy fills on minute bars when its window is short enough for minute candles, as the server decides. */
const minuteFills = (window: CopyWindow) => (Date.parse(window.to) - Date.parse(window.from)) / DAY_MS + 1 <= MINUTE_MAX_DAYS;

/** What the read found and how the copy differs from the wallet, one plain sentence each. `filled` is how many of the copied swaps the copy replayed; it is unknown until the run is done. */
export function copyLines(copy: CopyPlan, filled?: number): string[] {
  const { read } = copy;
  const readLine = read.cut
    ? `Read the first ${plural(read.copied, "swap")} and skipped ${read.skippedPairs} that were between two other tokens. The wallet traded more than the cap allows, so later ones were left out.`
    : `Read ${plural(read.copied, "swap")} and skipped ${read.skippedPairs} that were between two other tokens.`;
  const lines = [filled === undefined || filled === read.copied ? readLine : `${readLine} The copy filled ${plural(filled, "of them")}.`];
  if (read.first !== null && read.last !== null) lines.push(`The swaps read run from ${dayShort(read.first)} to ${dayShort(read.last)}.`);
  if (read.skippedCurve > 0) lines.push(`Skipped ${plural(read.skippedCurve, "more swap")} on the pump.fun bonding curve, which has no candles to fill on.`);
  lines.push(`A copy fills at the next ${minuteFills(copy.window) ? "minute" : "hour"}'s open, so its price differs from the wallet's.`, SIZING, BACKTEST);
  return lines;
}

/** How many copied swaps the copy replayed: every buy and sell it made, and every order the pool refused. */
const filledOf = (result: RunResult): number => result.trades.reduce((n, t) => n + t.buys.length + t.sells.length, 0) + result.skips.length;

type Lookup =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly data: WalletLookup };

interface FormProps {
  readonly source: DataSource;
  readonly now: Date;
  /** The wallet a "Copy <address>" idea named, already filled in. Null when the form opened from its link. */
  readonly initialWallet: string | null;
  readonly onRun: (ask: CopyAsk) => void;
  readonly onBack: () => void;
}

/** One small form: the wallet, the period and the token, which defaults to the one the wallet traded most. */
export function CopyForm({ source, now, initialWallet, onRun, onBack }: FormProps) {
  const [wallet, setWallet] = useState(initialWallet ?? "");
  const [days, setDays] = useState<number>(PERIODS[0]);
  const [picked, setPicked] = useState<string | null>(null);
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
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

  return (
    <section className="card copy-form" aria-label="Copy a wallet">
      <button type="button" className="copy-back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" />Back
      </button>
      <h2 className="copy-title">Copy a wallet</h2>
      <p className="copy-lede">See what copying a Solana wallet's swaps would have made, after fees and price impact.</p>
      <label className="field-label" htmlFor="copy-wallet">Wallet</label>
      <input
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

interface CardProps {
  readonly ask: CopyAsk;
  /** The finished copy, or null while it runs. */
  readonly result: RunResult | null;
  readonly compact: boolean;
}

/** The left card of a copy: whose swaps, which token, and what the copy could and couldn't repeat. */
export function CopyCard({ ask, result, compact }: CardProps) {
  const plan = result !== null && result.plan.kind === "copy" ? result.plan.copy : null;
  const lines = plan === null ? [`A copy fills at the next ${minuteFills(ask.window) ? "minute" : "hour"}'s open, so its price differs from the wallet's.`, SIZING, BACKTEST] : copyLines(plan, result === null ? undefined : filledOf(result));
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
        <span className="def">{dayOf(ask.window.from)} to {dayOf(ask.window.to)}</span>
        <span className="def">{minuteFills(ask.window) ? "Minute" : "Hourly"}</span>
      </div>
    </section>
  );
}
