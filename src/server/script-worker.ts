/**
 * Bun Worker entry point for running one QuickJS script pass off the HTTP server's main thread.
 */
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { sizeUsd } from "../engine";
import type { Market } from "../engine/api";
import { scriptTimeline } from "../script/adapter";
import { ScriptError } from "../script/error";
import { loadQuickJS, openSandbox, type Limits } from "../script/sandbox";
import { solPriceAt } from "./market";
import { WorkerRequestSchema, type WorkerResponse } from "./script-protocol";

declare var self: Worker;

let quickjs: Promise<QuickJSWASMModule> | null = null;

function reply(message: WorkerResponse): void {
  self.postMessage(message);
}

self.onmessage = async (event: MessageEvent<unknown>) => {
  const parsed = WorkerRequestSchema.safeParse(event.data);
  if (!parsed.success) {
    const rawId = typeof event.data === "object" && event.data !== null && "id" in event.data && typeof event.data.id === "number" ? event.data.id : -1;
    if (Number.isInteger(rawId) && rawId >= 0) {
      reply({ kind: "error", id: rawId, message: `Invalid worker request: ${parsed.error.issues[0]?.message ?? "invalid"}`, elapsedMs: 0 });
    }
    return;
  }
  const req = parsed.data;
  let started: number | null = null;
  try {
    const qjs = await (quickjs ??= loadQuickJS().catch((err) => {
      quickjs = null;
      throw err;
    }));
    started = Date.now();
    const limits: Limits = {
      deadline: started + req.limits.ms,
      timeoutMessage: req.limits.timeoutMessage,
      memoryBytes: req.limits.memoryBytes,
      stackBytes: req.limits.stackBytes,
    };
    const market: Market = {
      from: req.market.from,
      to: req.market.to,
      hourly: req.market.hourly,
      zoom: new Map(req.market.zoom),
      supply: req.market.supply,
    };
    const spend =
      req.spend.kind === "usd"
        ? sizeUsd({ amount: req.spend.amount, currency: "USD" }, () => Number.NaN)
        : sizeUsd({ amount: req.spend.amount, currency: "SOL" }, solPriceAt(req.spend.candles));
    const timeline = scriptTimeline(
      () => openSandbox(qjs, req.source, market.supply?.tokens ?? null, limits),
      market,
      { minutes: req.minutes, sizeUsd: spend, template: req.template },
    );
    reply({ kind: "ok", id: req.id, timeline, elapsedMs: Date.now() - started });
  } catch (error) {
    const elapsedMs = started === null ? 0 : Date.now() - started;
    if (error instanceof ScriptError) {
      reply({ kind: "script_error", id: req.id, error: { kind: error.kind, detail: error.detail, call: error.call }, elapsedMs });
      return;
    }
    reply({ kind: "error", id: req.id, message: error instanceof Error ? error.message : String(error), elapsedMs });
  }
};
