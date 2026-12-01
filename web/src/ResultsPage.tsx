import { lazy, Suspense, useEffect, useState } from "react";
import type { DataQuality, Holdout, Result, Run, Verdict } from "../../src/core/types";
import { ApiError, getResult, getRun, unlockHoldout } from "./api";
import { Fills } from "./Fills";
import { amount, pct, pts, shortId, sol, utc } from "./format";
import { SpecText } from "./Spec";
import { Credit, Delta, Figures, SectionHead, State } from "./ui";
import { useResource } from "./useResource";

const EquityChart = lazy(() => import("./EquityChart").then((module) => ({ default: module.EquityChart })));

type Loaded = { kind: "pending"; run: Run } | { kind: "failed"; run: Run } | { kind: "done"; result: Result };

async function loadRun(runId: string): Promise<Loaded> {
  const run = await getRun(runId);
  if (run.status === "running") return { kind: "pending", run };
  if (run.status === "error") return { kind: "failed", run };
  return { kind: "done", result: await getResult(runId) };
}

function verdictFigures(verdict: Verdict) {
  return [
    { label: "Trades", value: String(verdict.trades) },
    { label: "Wins", value: String(verdict.wins) },
    { label: "Gross return", value: pct(verdict.gross_pct) },
    { label: "Net return", value: <Delta value={verdict.net_pct}>{pct(verdict.net_pct)}</Delta> },
    { label: "Net SOL", value: `${sol(verdict.net_sol, 3)} SOL` },
  ];
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

function DataQualityStrip({ quality }: { quality: DataQuality }) {
  const deadRate = quality.pools === 0 ? 0 : (quality.dead_pools / quality.pools) * 100;
  return (
    <>
      <div className="strip">
        <Stat label="Fills priced" value={`${quality.fills_exact} exact, ${quality.fills_approx} approximate`} />
        <Stat label="Pools" value={String(quality.pools)} />
        <Stat label="Dead pools" value={`${quality.dead_pools} of ${quality.pools} (${deadRate.toFixed(0)}%)`} />
        <Stat label="Pools without data" value={String(quality.pools_without_data)} />
        <Stat label="Orders refused" value={String(quality.rejected_fills)} />
        <Stat label="Current-only inputs" value={quality.current_only_inputs.length === 0 ? "None" : quality.current_only_inputs.join(", ")} />
      </div>
      {quality.bias_warning !== null && (
        <p className="bias">
          <strong>Bias warning.</strong> {quality.bias_warning}
        </p>
      )}
    </>
  );
}

type UnlockState = { kind: "idle" } | { kind: "working" } | { kind: "memo"; memo: string; message: string } | { kind: "failed"; message: string };

async function untilUnlocked(runId: string, attempts: number): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const result = await getResult(runId);
    if (!result.holdout.locked) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 1500);
    await promise;
  }
  throw new Error("The holdout is still locked after the unlock was accepted.");
}

function HoldoutCard({ runId, holdout, onUnlocked }: { runId: string; holdout: Holdout; onUnlocked: () => void }) {
  const [unlock, setUnlock] = useState<UnlockState>({ kind: "idle" });
  const [signature, setSignature] = useState("");
  const { split_date: splitDate, training } = holdout;

  const attempt = async (proof?: { signature: string; wallet: string | null }) => {
    setUnlock({ kind: "working" });
    try {
      await unlockHoldout(runId, proof);
      await untilUnlocked(runId, 20);
      onUnlocked();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setUnlock(error instanceof ApiError && error.status === 409 && error.memo !== null ? { kind: "memo", memo: error.memo, message } : { kind: "failed", message });
    }
  };

  const lockedColumn = (
    <div className="holdout-col">
      <h3>Holdout, pools created on or after {splitDate}</h3>
      {unlock.kind === "working" && <button className="btn btn-primary" disabled>Unlocking…</button>}
      {unlock.kind === "idle" && (
        <>
          <Figures items={[{ label: "Specs tried on this lineage", value: String(holdout.specs_tried) }]} />
          <button className="btn btn-primary" onClick={() => attempt()}>
            Unlock holdout
          </button>
          <p className="note">Unlocking counts this spec as tried, so the number above is honest about how many were tested.</p>
        </>
      )}
      {unlock.kind === "memo" && (
        <>
          <p className="notice">{unlock.message}</p>
          <p className="note">
            Put this text in a Solana memo transaction from your wallet, then paste the transaction signature below.
          </p>
          <code className="memo">{unlock.memo}</code>
          <div className="inline">
            <input className="field" value={signature} onChange={(event) => setSignature(event.target.value)} placeholder="Transaction signature" aria-label="Memo transaction signature" />
            <button className="btn btn-primary" disabled={signature.trim() === ""} onClick={() => attempt({ signature: signature.trim(), wallet: null })}>
              Unlock with signature
            </button>
          </div>
        </>
      )}
      {unlock.kind === "failed" && (
        <>
          <p className="notice">{unlock.message}</p>
          <button className="btn btn-primary" onClick={() => attempt()}>
            Try again
          </button>
        </>
      )}
    </div>
  );

  const unlockedColumn =
    !holdout.locked && holdout.holdout !== null ? (
      <div className="holdout-col">
        <h3>Holdout, pools created on or after {splitDate}</h3>
        <Figures items={verdictFigures(holdout.holdout)} />
        <p className="note">
          Net return {pts(holdout.holdout.net_pct - training.net_pct)} against training.
          {holdout.memo_signature !== null && <> Memo on chain: <span className="mono" title={holdout.memo_signature}>{shortId(holdout.memo_signature)}</span>.</>}
        </p>
      </div>
    ) : !holdout.locked ? (
      <div className="holdout-col">
        <h3>Holdout, pools created on or after {splitDate}</h3>
        <p className="note">No pool in this window was created on or after the split, so there is nothing to hold out.</p>
      </div>
    ) : (
      lockedColumn
    );

  return (
    <section className="section">
      <SectionHead title="Holdout" sub="The strategy never saw these pools while it was tuned" />
      <div className="well">
        <div className="holdout-grid">
          <div className="holdout-col">
            <h3>Training, pools created before {splitDate}</h3>
            <Figures items={verdictFigures(training)} />
          </div>
          {unlockedColumn}
        </div>
      </div>
    </section>
  );
}

export function ResultView({ result, onUnlocked }: { result: Result; onUnlocked: () => void }) {
  const { verdict, data_quality: quality, holdout, concentration } = result;
  const baseline = concentration.baseline;
  return (
    <>
      <header className="page-head">
        <span className="eyebrow">
          Backtest · {utc(result.created_at)} · run {shortId(result.run_id)}
        </span>
        <h1 className="title">{result.spec.name}</h1>
        <SpecText spec={result.spec} />
      </header>

      <section className="section" aria-label="Data quality and verdict">
        <SectionHead title="Data quality and verdict" />
        <DataQualityStrip quality={quality} />
        <div className="verdict">
          <div className="verdict-side">
            <span className="verdict-label">Gross return</span>
            <span className="verdict-number muted">{pct(verdict.gross_pct)}</span>
            <span className="verdict-sub">
              Every fill at mid price. {sol(verdict.gross_sol, 3)} SOL on {amount(verdict.invested_sol, 2)} SOL invested.
            </span>
          </div>
          <div className="verdict-costs">
            <span className="stat-label">Costs</span>
            <span className="verdict-costs-value">{pts(-(verdict.gross_pct - verdict.net_pct))}</span>
            <span className="verdict-sub">{amount(verdict.gross_sol - verdict.net_sol, 3)} SOL of fees and impact</span>
          </div>
          <div className="verdict-side">
            <span className="verdict-label">Net return</span>
            <span className="verdict-number">{pct(verdict.net_pct)}</span>
            <span className="verdict-sub">
              What the pool really charged. {verdict.wins} of {verdict.trades} trades closed ahead.
            </span>
          </div>
        </div>
      </section>

      <HoldoutCard runId={result.run_id} holdout={holdout} onUnlocked={onUnlocked} />

      <section className="section">
        <SectionHead title="Concentration and baseline" sub="Without the lucky trades, and against buying every pool" />
        <div className="trio">
          <div className="metric">
            <h3>Mean trade without the best one</h3>
            <span className="metric-value">{pct(concentration.mean_return_without_best_trade_pct)}</span>
          </div>
          <div className="metric">
            <h3>Top 3 trades' share of the PnL</h3>
            <span className="metric-value">{(concentration.top3_share_of_pnl * 100).toFixed(0)}%</span>
          </div>
          <div className="metric">
            <h3>Buy every pool, hold to the end</h3>
            <span className="metric-value">
              <Delta value={baseline.net_pct}>{pct(baseline.net_pct)}</Delta>
            </span>
            <p className="note">
              {baseline.wins} of {baseline.trades} pools ended ahead. The strategy's net return is{" "}
              {pts(verdict.net_pct - baseline.net_pct)} against this.
            </p>
          </div>
        </div>
      </section>

      <section className="section">
        <SectionHead title="Equity" sub="Gross against net in SOL, with the gap as costs">
          <Credit />
        </SectionHead>
        <Suspense fallback={<div className="chart-wrap"><div className="chart" /></div>}>
          <EquityChart equity={result.equity} />
        </Suspense>
      </section>

      <section className="section">
        <SectionHead title="Fills" sub={`${result.fills.length} orders priced against real pool trades`}>
          <Credit />
        </SectionHead>
        <Fills fills={result.fills} />
      </section>

      <footer className="foot">
        Dataset {result.dataset_version} · Engine {result.engine_version} · {result.credits_used} CoinGecko credits · Spec {shortId(result.spec_hash)}
      </footer>
    </>
  );
}

export function ResultsPage({ runId }: { runId: string }) {
  const resource = useResource(() => loadRun(runId), [runId]);
  const pending = resource.status === "ready" && resource.data.kind === "pending";
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(resource.retry, 2000);
    return () => clearTimeout(timer);
  }, [pending, resource.retry]);

  switch (resource.status) {
    case "loading":
      return <State title="Loading the run" />;
    case "error":
      return (
        <State
          title="This run could not be loaded"
          detail={resource.error.message}
          action={
            <button className="btn" onClick={resource.retry}>
              Try again
            </button>
          }
        />
      );
    case "ready":
      switch (resource.data.kind) {
        case "pending":
          return <State title={resource.data.run.spec.name} detail="Still running. This page checks again every two seconds." />;
        case "failed":
          return <State title={resource.data.run.spec.name} detail={resource.data.run.error ?? "The run failed."} />;
        case "done":
          return <ResultView result={resource.data.result} onUnlocked={resource.retry} />;
      }
  }
}
