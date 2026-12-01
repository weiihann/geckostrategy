import { createHash } from "node:crypto";
import { SERIES, SpecSchema, type Spec } from "../core/spec";
import { compileExpr } from "../core/expr";
import { describeSpec } from "../core/describe";
import { ENGINE_VERSION, type Backtester, type Run, type Result, type RunOptions, type RunStore } from "../core/types";
import type { CoinGeckoClient } from "../ingest/client";
import { ingestWindow } from "../ingest/ingest";
import type { Store } from "../ingest/store";
import { commitMemo, memoText, verifyMemo, type SolanaConfig } from "./solana";

export type Validation =
  | { ok: true; spec: Spec; specHash: string; description: string[] }
  | { ok: false; errors: string[] };

export type StartedRun = { ok: true; run: Run } | { ok: false; errors: string[] };

export interface Service {
  runs: RunStore;
  client: CoinGeckoClient;
  /** Parsed candles and trades. Filled from the page cache before a run. */
  store: Store;
  backtester: Backtester;
  solana: SolanaConfig;
  publicUrl: string;
  validate(spec: unknown): Validation;
  /** Starts a run in the background. A run with the same id that already finished returns at once. */
  startRun(spec: unknown, options?: RunOptions): Promise<StartedRun>;
  awaitRun(id: string, timeoutMs: number): Promise<Run>;
  unlock(runId: string, args: { signature: string | null; wallet: string | null }): Promise<
    | { ok: true; signature: string; holdout: Result["holdout"] }
    | { ok: false; error: string; memo?: string }
  >;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function specHashOf(spec: Spec): string {
  return sha256(JSON.stringify(spec));
}

export function runIdOf(specHash: string, datasetVersion: string): string {
  return sha256(`${specHash}:${datasetVersion}:${ENGINE_VERSION}`).slice(0, 16);
}

export function createService(args: {
  runs: RunStore;
  client: CoinGeckoClient;
  store: Store;
  backtester: Backtester;
  solana: SolanaConfig;
  publicUrl: string;
}): Service {
  const { runs, client, store, backtester, solana, publicUrl } = args;

  function validate(spec: unknown): Validation {
    const parsed = SpecSchema.safeParse(spec);
    if (!parsed.success) {
      return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`) };
    }
    const errors: string[] = [];
    for (const [label, text] of [
      ["entry.expr", parsed.data.entry.expr],
      ["universe.eligibility", parsed.data.universe.eligibility],
    ] as const) {
      if (text === undefined) continue;
      const compiled = compileExpr(text);
      if (compiled.ok) continue;
      errors.push(`${label}: ${compiled.error}`);
    }
    const days = (Date.parse(parsed.data.universe.created_before) - Date.parse(parsed.data.universe.created_after)) / 86_400_000;
    if (days > 3) errors.push("universe: the creation window is at most 3 days per run");
    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, spec: parsed.data, specHash: specHashOf(parsed.data), description: describeSpec(parsed.data) };
  }

  async function startRun(spec: unknown, options: RunOptions = {}): Promise<StartedRun> {
    const checked = validate(spec);
    if (!checked.ok) return checked;
    const id = runIdOf(checked.specHash, backtester.datasetVersion());
    const existing = runs.get(id);
    if (existing !== null && existing.status === "done" && runs.result(id) !== null) return { ok: true, run: existing };

    const run: Run = {
      id,
      spec_hash: checked.specHash,
      spec: checked.spec,
      lineage_id: options.lineageId ?? null,
      status: "running",
      created_at: existing?.created_at ?? Date.now(),
      finished_at: null,
      error: null,
    };
    runs.put(run);

    // The run completes in the background. The HTTP layer returns the run at once and polls.
    // Candles for the window are ingested first, from the page cache where they exist.
    ingestWindow({
      client,
      store,
      from: Date.parse(checked.spec.universe.created_after),
      to: Math.min(Date.parse(checked.spec.universe.created_before), Date.now()),
      source: "auto",
    })
      .then(() => backtester.run(checked.spec, options))
      .then((result) => {
        // The server's run id is the one callers hold. The engine's own id is only a cache key inside it.
        const stored: Result = {
          ...result,
          run_id: run.id,
          holdout: { ...result.holdout, specs_tried: Math.max(1, runs.countLineage(run.lineage_id ?? "")) },
        };
        runs.putResult(stored);
        runs.put({ ...run, status: "done", finished_at: Date.now() });
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        runs.put({ ...run, status: "error", finished_at: Date.now(), error: message });
      });
    return { ok: true, run };
  }

  async function awaitRun(id: string, timeoutMs: number): Promise<Run> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const run = runs.get(id);
      if (run === null) throw new Error(`run ${id} not found`);
      if (run.status !== "running" || Date.now() >= deadline) return run;
      await Bun.sleep(500);
    }
  }

  async function unlock(
    runId: string,
    args: { signature: string | null; wallet: string | null },
  ): Promise<
    | { ok: true; signature: string; holdout: Result["holdout"] }
    | { ok: false; error: string; memo?: string }
  > {
    const run = runs.get(runId);
    if (run === null) return { ok: false, error: `run ${runId} not found` };
    if (runs.result(runId) === null) return { ok: false, error: "the run has no result yet" };
    const text = memoText(run.spec_hash);

    if (args.signature !== null) {
      const verified = await verifyMemo(solana, args.signature, run.spec_hash);
      if (!verified.ok) return { ok: false, error: `memo verification failed: ${verified.reason}` };
      if (args.wallet !== null && verified.signer !== args.wallet) {
        return { ok: false, error: "the memo was signed by a different wallet than the connected one" };
      }
      runs.unlock(runId, args.signature);
      return { ok: true, signature: args.signature, holdout: runs.result(runId)!.holdout };
    }

    if (solana.payer === null) {
      return {
        ok: false,
        error: "the server has no Solana payer. Set SOLANA_PAYER_SECRET_KEY, or sign this memo with your wallet",
        memo: text,
      };
    }
    const signature = await commitMemo(solana, run.spec_hash);
    runs.unlock(runId, signature);
    return { ok: true, signature, holdout: runs.result(runId)!.holdout };
  }

  return { runs, client, store, backtester, solana, publicUrl, validate, startRun, awaitRun, unlock };
}

/** What an MCP client sees instead of a result: the verdict and the facts it needs to judge it. */
export function summarize(result: Result, publicUrl: string): object {
  return {
    run_id: result.run_id,
    spec_hash: result.spec_hash,
    spec_name: result.spec.name,
    url: `${publicUrl}/?run=${result.run_id}`,
    verdict: result.verdict,
    verdict_note: "GeckoStrategy computation. Gross is before pool costs, net is after fee and impact.",
    data_quality: result.data_quality,
    holdout: {
      split_date: result.holdout.split_date,
      training: result.holdout.training,
      holdout: result.holdout.holdout,
      locked: result.holdout.locked,
      specs_tried: result.holdout.specs_tried,
      memo_signature: result.holdout.memo_signature,
    },
    concentration: result.concentration,
    positions: result.positions.length,
    first_fills: result.fills.slice(0, 20),
    credits_used: result.credits_used,
    engine_version: result.engine_version,
    series_allowed: Object.keys(SERIES),
    attribution: "Market data by CoinGecko API. Every return, fill and score is GeckoStrategy's computation.",
  };
}
