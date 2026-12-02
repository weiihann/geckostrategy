/** The HTTP routes in src/core/api.ts, plus /mcp, /skill.md and the Jupiter routes. */
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { Health, PreviewResponse, Progress, RunEvent, StressEvent, TokensResponse } from "../core/api";
import { decodeParam, PeriodSchema, SizeSchema, StrategySchema } from "../core/strategy";
import { poolAddress } from "../ingest/coingecko";
import { log } from "../ingest/log";
import { engineHash } from "../../scripts/engine-hash";
import type { ServerDeps } from "./deps";
import { handleMcp } from "./mcp";
import { previewCandles, runStrategy } from "./run";
import { DefaultedSchema } from "./schemas";
import { stressTest } from "./stress";
import { searchTokens } from "./tokens";

export interface AppOptions {
  readonly skill: string;
  /** Mounted at /api/jupiter. */
  readonly jupiter: Hono;
}

/** Streams progress as it happens and the outcome last, each as one JSON `message` event. */
function streamEvents<E extends { type: "outcome" }>(c: Context, work: (onProgress: (progress: Progress) => void) => Promise<E>): Response {
  return streamSSE(
    c,
    async (stream) => {
      // writeSSE is async; chaining keeps the events in the order the work emitted them.
      let written: Promise<void> = Promise.resolve();
      const send = (event: Progress | E) => {
        written = written.then(() => stream.writeSSE({ data: JSON.stringify(event) }));
      };
      const outcome = await work(send);
      send(outcome);
      await written;
    },
    // A bug must still end the stream with an outcome, or the UI waits forever. Both outcome types share "upstream".
    async (error, stream) => {
      log("server.stream_error", { path: c.req.path, message: error.message });
      await stream.writeSSE({ data: JSON.stringify({ type: "outcome", outcome: { ok: false, error: { code: "upstream", message: error.message } } }) });
    },
  );
}

export function createApp(deps: ServerDeps, options: AppOptions): Hono {
  const engine = engineHash();
  const app = new Hono();
  app.use("/api/*", cors({ origin: "*" }));
  app.use("/mcp", cors({ origin: "*", allowHeaders: ["content-type", "mcp-session-id", "mcp-protocol-version", "accept", "last-event-id"] }));

  app.get("/api/health", (c) => c.json({ ok: true, engine, creditsUsed: deps.api.credits } satisfies Health));

  app.get("/api/tokens", async (c) => c.json({ candidates: await searchTokens(deps, c.req.query("q") ?? "") } satisfies TokensResponse));

  app.get("/api/preview", async (c) => {
    const pool = poolAddress.safeParse(c.req.query("pool") ?? "");
    const period = decodeParam(c.req.query("period") ?? "", PeriodSchema);
    if (!pool.success || period === null) return c.json({ error: "pool must be a Solana pool address and period an encoded period." }, 400);
    return c.json({ candles: await previewCandles(deps, pool.data, period) } satisfies PreviewResponse);
  });

  app.get("/api/run", (c) =>
    streamEvents<Extract<RunEvent, { type: "outcome" }>>(c, async (onProgress) => {
      const strategy = decodeParam(c.req.query("s") ?? "", StrategySchema);
      const defaulted = DefaultedSchema.array().safeParse((c.req.query("d") ?? "").split(",").filter((x) => x !== ""));
      const pool = poolAddress.safeParse(c.req.query("pool") ?? "");
      if (strategy === null || !defaulted.success) {
        return { type: "outcome", outcome: { ok: false, error: { code: "invalid_strategy", message: "The strategy in the link does not decode to a valid strategy." } } };
      }
      if (!pool.success) return { type: "outcome", outcome: { ok: false, error: { code: "token_not_found", message: "pool must be a Solana pool address." } } };
      return { type: "outcome", outcome: await runStrategy(deps, { strategy, defaulted: defaulted.data, pool: pool.data }, onProgress) };
    }),
  );

  app.get("/api/runs/:id", (c) => {
    const text = deps.store.get("run", c.req.param("id"));
    return text === null ? c.json({ error: "No run with that id." }, 404) : c.body(text, 200, { "content-type": "application/json; charset=utf-8" });
  });

  app.get("/api/stress", (c) =>
    streamEvents<Extract<StressEvent, { type: "outcome" }>>(c, async (onProgress) => {
      const runId = c.req.query("run") ?? "";
      const size = decodeParam(c.req.query("size") ?? "", SizeSchema);
      if (runId === "" || size === null) {
        return { type: "outcome", outcome: { ok: false, error: { code: "invalid_strategy", message: "run must name a stored run and size an encoded size." } } };
      }
      return { type: "outcome", outcome: await stressTest(deps, { runId, size }, onProgress) };
    }),
  );

  app.route("/api/jupiter", options.jupiter);
  app.all("/mcp", (c) => handleMcp(deps, c.req.raw));
  app.get("/skill.md", (c) => c.text(options.skill, 200, { "content-type": "text/markdown; charset=utf-8" }));

  app.onError((error, c) => {
    log("server.error", { path: c.req.path, message: error.message });
    return c.json({ error: error.message }, 500);
  });
  return app;
}
