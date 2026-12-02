import { useState } from "react";
import type { ReplayPair, ReplayResult } from "../../src/core/types";
import { getResult, replayWallet, useFixtures } from "./api";
import { EXIT_REASON, amount, shortId, sol, tokenLabel, utc, usdAmount } from "./format";
import { fixtureDemoWallet } from "./fixtures";
import { connectPhantom, getPhantom, type PhantomProvider } from "./phantom";
import { Link, hrefFor } from "./route";
import { Credit, Delta, Figures, SectionHead, State } from "./ui";
import { useResource } from "./useResource";

type Wallet = { kind: "none" } | { kind: "demo"; address: string } | { kind: "phantom"; address: string; provider: PhantomProvider };

function Total({ label, value }: { label: string; value: number }) {
  return (
    <div className="total">
      <span className="total-label">{label}</span>
      <span className="total-value">
        <Delta value={value}>{sol(value, 3)}</Delta> <span className="unit">SOL</span>
      </span>
    </div>
  );
}

/** An entry both the wallet and the rule have closed, so every figure in the row is known. */
type ClosedTrade = ReplayPair & { real_exit_at: number; real_exit_sol: number; rule_exit_at: number };

function isClosed(trade: ReplayPair): trade is ClosedTrade {
  return trade.real_exit_at !== null && trade.real_exit_sol !== null && trade.rule_exit_at !== null;
}

function TradeRow({ trade }: { trade: ClosedTrade }) {
  const reason = trade.exit_reason === null ? "exit" : EXIT_REASON[trade.exit_reason];
  const ruleExit = `${reason.charAt(0).toUpperCase()}${reason.slice(1)} at ${utc(trade.rule_exit_at)}`;
  const saved = trade.after_slippage_sol - trade.real_exit_sol;
  return (
    <tr>
      <td>
        <span className="token">{tokenLabel(trade.token)}</span> <span className="mono dim">{shortId(trade.pool)}</span>
      </td>
      <td className="l">
        {utc(trade.entered_at)}
        <div className="cell-sub">{amount(trade.size_sol, 3)} SOL in</div>
      </td>
      <td className="l">
        {utc(trade.real_exit_at)}
        <div className="cell-sub">
          {amount(trade.real_exit_sol, 3)} SOL back, <Delta value={trade.real_exit_sol - trade.size_sol}>{sol(trade.real_exit_sol - trade.size_sol, 3)}</Delta>
        </div>
      </td>
      <td className="l">
        {ruleExit}
        <div className="cell-sub">{amount(trade.rule_exit_sol, 3)} SOL back at mid</div>
      </td>
      <td>
        {amount(trade.after_slippage_sol, 3)} SOL
        <div className="cell-sub">after fee and impact</div>
      </td>
      <td>
        <Delta value={saved}>{sol(saved, 3)} SOL</Delta>
      </td>
    </tr>
  );
}

export function ReplayView({ replay }: { replay: ReplayResult }) {
  const closed = replay.trades.filter(isClosed);
  // Entries the rule improved first, then the rest; each group oldest first.
  const listed = [...closed].sort((a, b) => Number(b.saved) - Number(a.saved) || a.entered_at - b.entered_at);
  const ahead = closed.filter((trade) => trade.saved).length;
  const cg = replay.coin_gecko_pnl;
  return (
    <>
      <section className="section">
        <SectionHead title="Your wallet against the rule" sub={`${replay.window.from} to ${replay.window.to}`} />
        <div className="totals">
          <Total label="You" value={replay.you_sol} />
          <span className="arrow" aria-hidden="true">
            →
          </span>
          <Total label="The rule's exits on those entries" value={replay.rule_sol} />
          <span className="arrow" aria-hidden="true">
            →
          </span>
          <Total label="After pool slippage" value={replay.after_slippage_sol} />
        </div>
        <p className="note">
          What your own exits really closed, what the rule's exits return at mid prices on the same entries, and what is left after the
          pool's fee and impact.
        </p>
      </section>

      <section className="section">
        <SectionHead title="Your exits against the rule's" sub={`The rule comes out ahead on ${ahead} of ${closed.length} closed entries.`}>
          <Credit />
        </SectionHead>
        {listed.length === 0 ? (
          <p className="note">No entry in this window has been closed by both you and the rule.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Pool</th>
                <th className="l">Your entry</th>
                <th className="l">Your exit</th>
                <th className="l">The rule's exit</th>
                <th>After slippage</th>
                <th>Saved</th>
              </tr>
            </thead>
            <tbody>
              {listed.map((trade) => (
                <TradeRow key={`${trade.pool}:${trade.entered_at}`} trade={trade} />
              ))}
            </tbody>
          </table>
        )}
      </section>

      <aside className="well cg-card">
        <h3>CoinGecko's figures</h3>
        <p className="note">CoinGecko's own PnL for this wallet in USD, shown as theirs and not mixed with the SOL figures above.</p>
        <Figures
          items={[
            {
              label: "Realized PnL",
              value: cg.realized_usd === null ? "Not available" : <Delta value={cg.realized_usd}>{usdAmount(cg.realized_usd)}</Delta>,
            },
            {
              label: "Unrealized PnL",
              value: cg.unrealized_usd === null ? "Not available" : <Delta value={cg.unrealized_usd}>{usdAmount(cg.unrealized_usd)}</Delta>,
            },
          ]}
        />
        <Credit />
      </aside>
    </>
  );
}

export function ReplayPage({ runId }: { runId: string }) {
  const strategy = useResource(() => getResult(runId), [runId]);
  const [wallet, setWallet] = useState<Wallet>({ kind: "none" });
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const specHash = strategy.status === "ready" ? strategy.data.spec_hash : null;
  const replay = useResource(
    () => (wallet.kind === "none" || specHash === null ? Promise.resolve(null) : replayWallet(wallet.address, specHash)),
    [wallet, specHash],
  );
  const provider = getPhantom();

  const connect = async () => {
    if (provider === null) return;
    setConnecting(true);
    setConnectError(null);
    try {
      const address = await connectPhantom(provider);
      if (address !== null) setWallet({ kind: "phantom", address, provider });
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : String(error));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    if (wallet.kind === "phantom") await wallet.provider.disconnect();
    setWallet({ kind: "none" });
  };

  return (
    <>
      <header className="page-head">
        <span className="eyebrow">Wallet replay</span>
        <h1 className="title">Replay your wallet under this strategy</h1>
        {strategy.status === "ready" && (
          <p className="spec-text">
            The exits of <Link href={hrefFor("results", runId)}>{strategy.data.spec.name}</Link>, run on the entries your wallet really made.
          </p>
        )}
      </header>

      {strategy.status === "error" && <State title="This run has no result to replay" detail={strategy.error.message} />}

      {strategy.status !== "error" && (
        <div className="connect">
          {wallet.kind === "none" ? (
            useFixtures ? (
              <button className="btn btn-primary" onClick={() => setWallet({ kind: "demo", address: fixtureDemoWallet })}>
                Load demo wallet
              </button>
            ) : provider === null ? (
              <p>
                Phantom is not installed. <a href="https://phantom.app">Get Phantom</a>, then come back to replay your wallet.
              </p>
            ) : (
              <button className="btn btn-primary" onClick={connect} disabled={connecting}>
                {connecting ? "Waiting for Phantom…" : "Connect Phantom"}
              </button>
            )
          ) : (
            <>
              <span>
                Connected <span className="mono">{shortId(wallet.address)}</span>
                {wallet.kind === "demo" ? ", demo wallet" : ""}
              </span>
              <button className="btn" onClick={disconnect}>
                Disconnect
              </button>
            </>
          )}
          {connectError !== null && <p className="notice">{connectError}</p>}
        </div>
      )}

      {strategy.status !== "error" && !(replay.status === "ready" && replay.data !== null) && (
        <ol className="steps">
          <li>{useFixtures ? "Connect Phantom, or load the demo wallet." : "Connect Phantom."}</li>
          <li>We pull 30 days of your swaps from CoinGecko.</li>
          <li>Your real exits go against the rule's exits on the same entries, with the pool's fee and impact.</li>
          <li>Three totals come back: what your exits really closed, what the rule's exits return on the same entries, and what is left after the pool's fee and impact.</li>
        </ol>
      )}

      {replay.status === "loading" && <State title="Replaying your wallet" />}
      {replay.status === "error" && (
        <State
          title="The replay failed"
          detail={replay.error.message}
          action={
            <button className="btn" onClick={replay.retry}>
              Try again
            </button>
          }
        />
      )}
      {replay.status === "ready" && replay.data !== null && <ReplayView replay={replay.data} />}
    </>
  );
}
