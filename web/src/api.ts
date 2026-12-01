// Everything the browser reads from /api. Responses are parsed against the contract schemas in contract.ts
// before any page sees them. VITE_USE_FIXTURES=1 answers from fixtures.ts instead of the network.
import type { ReplayResult, Result, Run, Spec } from "../../src/core/types";
import { z } from "zod";
import { ErrorBodySchema, ReplayResultSchema, ResultSchema, RunSchema, RunsSchema } from "./contract";
import { fixtureDemoRun, fixtureMemoSignature, fixtureReplay, fixtureResult, fixtureRuns } from "./fixtures";

export const useFixtures = import.meta.env.VITE_USE_FIXTURES === "1";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The memo a locked holdout asks the reader to put on chain, when the server has no payer. */
    readonly memo: string | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function call<T>(schema: z.ZodType<T>, path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(
      `/api${path}`,
      body === undefined ? { method: "GET" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
  } catch {
    throw new ApiError("Could not reach the GeckoStrategy server.", 0);
  }
  const payload: unknown = parseJson(await response.text());
  if (!response.ok) {
    const error = ErrorBodySchema.safeParse(payload);
    throw new ApiError(
      error.success ? error.data.error : `The server answered ${response.status}.`,
      response.status,
      error.success ? (error.data.memo ?? null) : null,
    );
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const where = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new ApiError(`The answer to ${path} has a shape GeckoStrategy could not read: ${where}.`, 502);
  }
  return parsed.data;
}

/** Most recent first. */
export async function listRuns(): Promise<Run[]> {
  return useFixtures ? fixtureRuns : call(RunsSchema, "/runs");
}

export async function getRun(id: string): Promise<Run> {
  if (useFixtures) {
    const run = fixtureRuns.find((r) => r.id === id);
    if (run === undefined) throw new ApiError("not found", 404);
    return run;
  }
  return call(RunSchema, `/runs/${encodeURIComponent(id)}`);
}

let fixtureUnlockAt: number | null = null;

/** 404 while the run is still going. */
export async function getResult(id: string): Promise<Result> {
  if (useFixtures) {
    const unlocked = fixtureUnlockAt !== null && Date.now() >= fixtureUnlockAt;
    if (!unlocked) return fixtureResult;
    return { ...fixtureResult, holdout: { ...fixtureResult.holdout, locked: false, memo_signature: fixtureMemoSignature } };
  }
  return call(ResultSchema, `/runs/${encodeURIComponent(id)}/result`);
}

/** Starts a run. Navigate to `/?run=<id>` and poll getResult. */
export async function postRun(spec: Spec, options?: { lineageId?: string | null }): Promise<Run> {
  if (useFixtures) return fixtureDemoRun;
  return call(RunSchema, "/runs", { spec, lineage_id: options?.lineageId ?? null });
}

/**
 * Unlocks the holdout. When the server has a Solana payer it commits the memo itself. Without one it answers
 * 409 with the memo text and `proof.signature` must name a transaction that already carries it on chain.
 */
export async function unlockHoldout(id: string, proof?: { signature: string; wallet: string | null }): Promise<void> {
  if (useFixtures) {
    fixtureUnlockAt = Date.now() + 1500;
    return;
  }
  await call(z.unknown(), `/runs/${encodeURIComponent(id)}/unlock`, proof ?? {});
}

export async function replayWallet(wallet: string, specHash: string): Promise<ReplayResult> {
  if (useFixtures) return fixtureReplay;
  return call(ReplayResultSchema, "/replay", { wallet, spec_hash: specHash });
}
