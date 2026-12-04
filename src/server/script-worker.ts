/**
 * Entry point of a script runner: a `bun` child process the server starts to run QuickJS script passes off its own
 * thread. Each request arrives on the IPC channel the server started the process with and is answered on it. The
 * process exits when that channel closes, which is the server going away.
 */
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { sizeUsd } from "../engine";
import type { Market } from "../engine/api";
import { scriptTimeline } from "../script/adapter";
import { ScriptError } from "../script/error";
import { openSandbox, type Limits } from "../script/sandbox";
import { solPriceAt } from "./market";
import { WorkerRequestSchema, type WorkerResponse } from "./script-protocol";

/**
 * The most memory a runner's QuickJS may take from the machine. QuickJS's own quota counts what a script asks for,
 * not the room its allocator needs to serve it: a loop filling 10,000-element arrays fails at the 32 MB quota only
 * after growing to 2 GB, the most a 32-bit WebAssembly memory holds. A program that keeps 25 MB of data needs 45 MB.
 * Past this size the allocator refuses a block, and the script fails as out of memory.
 */
export const WORKER_MEMORY_BYTES = 96 * 1024 * 1024;
const WASM_PAGE = 65_536;
/** What the module starts with. Every shipped program runs inside it. */
const INITIAL_BYTES = 16 * 1024 * 1024;

let quickjs: Promise<QuickJSWASMModule> | null = null;

function reply(message: WorkerResponse): void {
  process.send?.(message);
}

process.on("disconnect", () => process.exit(0));

process.on("message", async (message: unknown) => {
  const parsed = WorkerRequestSchema.safeParse(message);
  if (!parsed.success) {
    const rawId = typeof message === "object" && message !== null && "id" in message && typeof message.id === "number" ? message.id : -1;
    if (Number.isInteger(rawId) && rawId >= 0) {
      reply({ kind: "error", id: rawId, message: `Invalid worker request: ${parsed.error.issues[0]?.message ?? "invalid"}`, elapsedMs: 0 });
    }
    return;
  }
  const req = parsed.data;
  let started: number | null = null;
  try {
    // A memory with a ceiling, which the module otherwise grows to 2 GB.
    const qjs = await (quickjs ??= newQuickJSWASMModuleFromVariant(
      newVariant(variant, { wasmMemory: new WebAssembly.Memory({ initial: INITIAL_BYTES / WASM_PAGE, maximum: WORKER_MEMORY_BYTES / WASM_PAGE }) }),
    ).catch((err) => {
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
});
