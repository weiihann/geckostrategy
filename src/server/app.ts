/** The HTTP routes in src/core/api.ts, plus /mcp, /skill.md and the Jupiter routes. */
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { Health, PreviewResponse, Progress, RunEvent, StressEvent, TokensResponse } from "../core/api";
import { decodeParam, PeriodSchema, SizeSchema, StrategySchema } from "../core/strategy";
import { BudgetError, CancelledError } from "../ingest/client";
import { poolAddress } from "../ingest/coingecko";
import { log } from "../ingest/log";
import { engineHash } from "../../scripts/engine-hash";
import type { ServerDeps } from "./deps";
import { clientLimits, DEFAULT_LIMITS, type LimitOptions } from "./limits";
import { handleMcp } from "./mcp";
import { previewCandles, runStrategy } from "./run";
import { DefaultedSchema } from "./schemas";
import { stressTest } from "./stress";
import { searchTokens } from "./tokens";

export interface AppOptions {
  readonly skill: string;
  /** Mounted at /api/jupiter. */
  readonly jupiter: Hono;
  /** The site's own origin. When set, only it may read /api/jupiter answers in a browser. */
  readonly publicOrigin: string | null;
  /** Read the client IP from `fly-client-ip`. Only Fly's proxy sets it; anywhere else a client could forge it. */
  readonly trustFlyClientIp: boolean;
  readonly limits?: LimitOptions;
  /** Quiet time after which a stream sends a comment, so proxies and Bun keep it open. */
  readonly heartbeatMs?: number;
}

/** What Bun.serve passes with each request: the peer's address. */
export interface Bindings {
  readonly ip?: string;
}

type AppContext = Context<{ Bindings: Bindings }>;

const HEARTBEAT_MS = 15_000;

/**
 * Streams progress as it happens and the outcome last, each as one JSON `message` event, with a comment every
 * `heartbeatMs`. When the client goes away the signal aborts, so the work stops spending; work that still finishes is
 * stored as usual. `release` runs once the work is over.
 */
function streamEvents<E extends { type: "outcome" }>(
  c: AppContext,
  heartbeatMs: number,
  release: () => void,
  work: (onProgress: (progress: Progress) => void, signal: AbortSignal) => Promise<E>,
): Response {
  return streamSSE(
    c,
    async (stream) => {
      const gone = new AbortController();
      stream.onAbort(() => gone.abort(new CancelledError("The client disconnected, so the work stopped.")));
      // writeSSE is async; chaining keeps the events in the order the work emitted them.
      let written: Promise<void> = Promise.resolve();
      const send = (event: Progress | E) => {
        written = written.then(() => stream.writeSSE({ data: JSON.stringify(event) }));
      };
      const beat = setInterval(() => {
        written = written.then(() => stream.write(": keepalive\n\n").then(() => undefined));
      }, heartbeatMs);
      try {
        send(await work(send, gone.signal));
        await written;
      } finally {
        clearInterval(beat);
        release();
      }
    },
    // A bug must still end the stream with an outcome, or the UI waits forever. Both outcome types share "upstream".
    async (error, stream) => {
      log("server.stream_error", { path: c.req.path, message: error.message });
      await stream.writeSSE({ data: JSON.stringify({ type: "outcome", outcome: { ok: false, error: { code: "upstream", message: error.message } } }) });
    },
  );
}

export function createApp(deps: ServerDeps, options: AppOptions): Hono<{ Bindings: Bindings }> {
  const engine = engineHash();
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const limits = clientLimits(deps.api, options.limits ?? DEFAULT_LIMITS, deps.now);
  const app = new Hono<{ Bindings: Bindings }>();

  const ipOf = (c: AppContext): string => (options.trustFlyClientIp ? c.req.header("fly-client-ip") : undefined) ?? c.env?.ip ?? "unknown";
  /** The server's work on behalf of this client: every credit it spends counts toward the client's hour. */
  const scoped = (ip: string): ServerDeps => {
    const hour = limits.api(ip);
    return { ...deps, api: { get: hour.get, credits: deps.api.credits } };
  };
  const tooMany = (c: AppContext, message: string) => c.json({ error: message }, 429);

  app.use(
    "/api/*",
    cors({
      // Any page may read the CoinGecko routes. The Jupiter key is the site's, so only the site's own pages may use it.
      origin: (origin, c) => (c.req.path.startsWith("/api/jupiter") && options.publicOrigin !== null ? (origin === options.publicOrigin ? origin : null) : "*"),
    }),
  );
  app.use("/mcp", cors({ origin: "*", allowHeaders: ["content-type", "mcp-session-id", "mcp-protocol-version", "accept", "last-event-id"] }));

  app.get("/api/health", (c) => c.json({ ok: true, engine, creditsUsed: deps.api.credits } satisfies Health));

  app.get("/api/tokens", async (c) => {
    const ip = ipOf(c);
    const spent = limits.spent(ip);
    if (spent !== null) return tooMany(c, spent);
    return c.json({ candidates: await searchTokens(scoped(ip), c.req.query("q") ?? "") } satisfies TokensResponse);
  });

  app.get("/api/preview", async (c) => {
    const pool = poolAddress.safeParse(c.req.query("pool") ?? "");
    const period = decodeParam(c.req.query("period") ?? "", PeriodSchema);
    if (!pool.success || period === null) return c.json({ error: "pool must be a Solana pool address and period an encoded period." }, 400);
    const ip = ipOf(c);
    const spent = limits.spent(ip);
    if (spent !== null) return tooMany(c, spent);
    return c.json({ candles: await previewCandles(scoped(ip), pool.data, period) } satisfies PreviewResponse);
  });

  app.get("/api/run", (c) => {
    const ip = ipOf(c);
    const slot = limits.admit(ip);
    // An EventSource cannot read a refused response, so the refusal arrives as the stream's outcome.
    if (!slot.ok) {
      return streamEvents<Extract<RunEvent, { type: "outcome" }>>(c, heartbeatMs, () => {}, async () => ({
        type: "outcome",
        outcome: { ok: false, error: { code: "rate_limited", message: slot.message } },
      }));
    }
    return streamEvents<Extract<RunEvent, { type: "outcome" }>>(c, heartbeatMs, slot.release, async (onProgress, signal) => {
      const strategy = decodeParam(c.req.query("s") ?? "", StrategySchema);
      const defaulted = DefaultedSchema.array().safeParse((c.req.query("d") ?? "").split(",").filter((x) => x !== ""));
      const pool = poolAddress.safeParse(c.req.query("pool") ?? "");
      if (strategy === null || !defaulted.success) {
        return { type: "outcome", outcome: { ok: false, error: { code: "invalid_strategy", message: "The strategy in the link does not decode to a valid strategy." } } };
      }
      if (!pool.success) return { type: "outcome", outcome: { ok: false, error: { code: "token_not_found", message: "pool must be a Solana pool address." } } };
      return { type: "outcome", outcome: await runStrategy(scoped(ip), { strategy, defaulted: defaulted.data, pool: pool.data }, onProgress, signal) };
    });
  });

  app.get("/api/runs/:id", (c) => {
    const text = deps.store.get("run", c.req.param("id"));
    return text === null ? c.json({ error: "No run with that id." }, 404) : c.body(text, 200, { "content-type": "application/json; charset=utf-8" });
  });

  app.get("/api/stress", (c) => {
    const ip = ipOf(c);
    const slot = limits.admit(ip);
    if (!slot.ok) {
      return streamEvents<Extract<StressEvent, { type: "outcome" }>>(c, heartbeatMs, () => {}, async () => ({
        type: "outcome",
        outcome: { ok: false, error: { code: "rate_limited", message: slot.message } },
      }));
    }
    return streamEvents<Extract<StressEvent, { type: "outcome" }>>(c, heartbeatMs, slot.release, async (onProgress, signal) => {
      const runId = c.req.query("run") ?? "";
      const size = decodeParam(c.req.query("size") ?? "", SizeSchema);
      if (runId === "" || size === null) {
        return { type: "outcome", outcome: { ok: false, error: { code: "invalid_strategy", message: "run must name a stored run and size an encoded size." } } };
      }
      return { type: "outcome", outcome: await stressTest(scoped(ip), { runId, size }, onProgress, signal) };
    });
  });

  // The server's Jupiter key: a pace per client, and a signed-in wallet for everything but prices and signing in.
  app.use("/api/jupiter/*", async (c, next) => {
    const paced = limits.jupiter(ipOf(c));
    if (paced !== null) return c.json({ code: "invalid_request", message: paced }, 429);
    const route = c.req.path.slice("/api/jupiter".length);
    if (route !== "/price" && !route.startsWith("/auth/") && !c.req.header("Authorization")) {
      return c.json({ code: "invalid_request", message: "Sign in with your wallet first: this call needs the access token from /auth/verify." }, 401);
    }
    await next();
  });
  app.route("/api/jupiter", options.jupiter);

  // Only run_strategy takes a slot: listing tools or parsing a sentence spends nothing.
  app.all("/mcp", (c) => {
    const ip = ipOf(c);
    return handleMcp(scoped(ip), c.req.raw, () => limits.admit(ip));
  });
  app.get("/skill.md", (c) => c.text(options.skill, 200, { "content-type": "text/markdown; charset=utf-8" }));

  app.onError((error, c) => {
    // A client's hour or the month's credits ran out partway through a search or a preview.
    if (error instanceof BudgetError) return c.json({ error: error.message }, 429);
    log("server.error", { path: c.req.path, message: error.message });
    return c.json({ error: error.message }, 500);
  });
  return app;
}
