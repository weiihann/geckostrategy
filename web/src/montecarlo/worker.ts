import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import type { RunResult } from "../../../src/core/result";
import type { Market, Timeline } from "../../../src/engine/api";
import { runMonteCarlo, type MonteCarloOptions, type MonteCarloOutcome } from "../../../src/montecarlo/sim";

export type MonteCarloRequest = { readonly kind: "start"; readonly result: RunResult };

export type MonteCarloResponse =
  | { readonly kind: "progress"; readonly done: number; readonly total: number }
  | { readonly kind: "done"; readonly outcome: MonteCarloOutcome }
  | { readonly kind: "error"; readonly message: string };

const SCRIPT_PASS_MS = 1_500;
const SCRIPT_BUDGET_MS = 12_000;

interface ScriptRuntime {
  readonly qjs: QuickJSWASMModule;
  readonly scriptTimelineFn: typeof import("../../../src/script/adapter").scriptTimelineFn;
}

let runtimePromise: Promise<ScriptRuntime> | null = null;

function loadScriptRuntime(): Promise<ScriptRuntime> {
  runtimePromise ??= Promise.all([
    import("@jitl/quickjs-wasmfile-release-sync"),
    import("quickjs-emscripten-core"),
    import("../../../src/script/adapter"),
  ])
    .then(async ([{ default: variant }, { newQuickJSWASMModuleFromVariant }, { scriptTimelineFn }]) => ({
      qjs: await newQuickJSWASMModuleFromVariant(variant),
      scriptTimelineFn,
    }))
    .catch((error: unknown) => {
      runtimePromise = null;
      throw error;
    });
  return runtimePromise;
}

interface WorkerScope {
  addEventListener(type: "message", listener: (event: MessageEvent<MonteCarloRequest>) => void): void;
  postMessage(message: MonteCarloResponse): void;
}

const scope = globalThis as unknown as WorkerScope;

async function handleStart(result: RunResult): Promise<void> {
  const onProgress = (done: number, total: number): void => {
    scope.postMessage({ kind: "progress", done, total });
  };

  let options: MonteCarloOptions = { onProgress };

  if (result.plan.kind === "script" && result.plan.script.timeframe !== "minute") {
    const { qjs, scriptTimelineFn } = await loadScriptRuntime();
    const { script } = result.plan;
    const template = script.template !== undefined;
    const runScriptPath = (market: Market, spend: (tsMs: number) => number): Timeline =>
      scriptTimelineFn(qjs, script.source, { minutes: null, sizeUsd: spend, template }, SCRIPT_PASS_MS, SCRIPT_PASS_MS)(market);

    options = {
      onProgress,
      budgetMs: SCRIPT_BUDGET_MS,
      runScriptPath,
    };
  }

  const outcome = runMonteCarlo(result, options);
  scope.postMessage({ kind: "done", outcome });
}

if (typeof document === "undefined" && typeof scope.addEventListener === "function") {
  scope.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.kind !== "start") return;
    void handleStart(msg.result).catch((error: unknown) => {
      scope.postMessage({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });
}
