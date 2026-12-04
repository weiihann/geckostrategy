/** The HTTP routes in src/core/api.ts, plus /mcp and the Jupiter proxy. */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { CohortResponse, Health, PreviewResponse, Progress, RunEvent, ScriptSaved, TokensResponse, TopTraders, WalletLookup, WhatIfResponse } from "../core/api";
import type { RunOutcome } from "../core/result";
import { CopyAskSchema, CopyWindowSchema, decodeParam, PeriodSchema, ScriptSchema, StrategySchema, type Plan } from "../core/strategy";
import { BudgetError, CancelledError, meter } from "../ingest/client";
import { poolAddress, tokenAddress, walletAddress } from "../ingest/coingecko";
import { log } from "../ingest/log";
import { RUN_MS } from "../script/adapter";
import { engineHash } from "../../scripts/engine-hash";
import type { ServerDeps } from "./deps";
import { clientLimits, DEFAULT_LIMITS, type LimitOptions } from "./limits";
import { previewCandles, runPlan, scriptId, type RunRequest } from "./run";
import { lookupWallet, topTraders, TRADER_CALL_CAP, WALLET_CALL_CAP } from "./copy";
import { must } from "./market";
import { DefaultedSchema } from "./schemas";
import { HELD_SCRIPTS, heldScripts, type HeldOptions } from "./store";
import { searchTokens } from "./tokens";
import { handleMcp } from "./mcp";
import { checkCohort } from "./cohort";
import { whatIf } from "./whatif";

export interface AppOptions {
  /** Read the client IP from `fly-client-ip`. Only Fly's proxy sets it; anywhere else a client could forge it. */
  readonly trustFlyClientIp: boolean;
  /** Mounted at /api/jupiter. */
  readonly jupiter: Hono;
  /** Mounted at /api/solana, for a wallet's balances and a rehearsal's simulation. Absent where no wallet is read. */
  readonly solana?: Hono;
  /** The site's own origin. When set, only it may read /api/jupiter answers in a browser. */
  readonly publicOrigin: string | null;
  readonly held?: HeldOptions;
  readonly limits?: LimitOptions;
  /** Quiet time after which a stream sends a comment, so proxies and Bun keep it open. */
  readonly heartbeatMs?: number;
  /** Script time one what-if grid or a similar-tokens check may spend over all its passes. A run's by default. */
  readonly checkRunMs?: number;
}

/** What Bun.serve passes with each request: the peer's address. */
export interface Bindings {
  readonly ip?: string;
}

type AppContext = Context<{ Bindings: Bindings }>;
type RunOutcomeEvent = Extract<RunEvent, { type: "outcome" }>;

const HEARTBEAT_MS = 15_000;
/** A script's source is at most 16,000 characters, so a body past this is not a script. */
const MAX_SCRIPT_BYTES = 32 * 1024;
/** An MCP request carries at most one script with its JSON-RPC envelope. */
const MAX_MCP_BYTES = 2 * MAX_SCRIPT_BYTES;
/** A what-if grid parses its sentence about 25 times, so the sentence is bounded like a long idea, not a script. */
const MAX_SENTENCE = 1_000;

/**
 * Streams a run's progress as it happens and the outcome last, each as one JSON `message` event, with a comment every
 * `heartbeatMs`. When the client goes away the signal aborts, so the work stops spending; work that still finishes is
 * stored as usual. `release` runs once the work is over.
 */
function streamRun(
  c: AppContext,
  heartbeatMs: number,
  release: () => void,
  work: (onProgress: (progress: Progress) => void, signal: AbortSignal) => Promise<RunOutcomeEvent>,
): Response {
  return streamSSE(
    c,
    async (stream) => {
      const gone = new AbortController();
      stream.onAbort(() => gone.abort(new CancelledError("The client disconnected, so the work stopped.")));
      // writeSSE is async; chaining keeps the events in the order the work emitted them.
      let written: Promise<void> = Promise.resolve();
      const send = (event: RunEvent) => {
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
    // A bug must still end the stream with an outcome, or the UI waits forever.
    async (error, stream) => {
      log("server.stream_error", { path: c.req.path, message: error.message });
      await stream.writeSSE({ data: JSON.stringify({ type: "outcome", outcome: { ok: false, error: { code: "upstream", message: error.message } } }) });
    },
  );
}

export function createApp(deps: ServerDeps, options: AppOptions): Hono<{ Bindings: Bindings }> {
  const engine = engineHash();
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const checkRunMs = options.checkRunMs ?? RUN_MS;
  const limits = clientLimits(deps.api, options.limits ?? DEFAULT_LIMITS, deps.now);
  const scripts = heldScripts(options.held ?? HELD_SCRIPTS, deps.now);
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
      // Any page may read the CoinGecko routes. Jupiter calls spend the site's key or its keyless quota, so only its own pages may make them.
      origin: (origin, c) => (c.req.path.startsWith("/api/jupiter") && options.publicOrigin !== null ? (origin === options.publicOrigin ? origin : null) : "*"),
    }),
  );

  app.get("/api/health", (c) => c.json({ ok: true, engine, creditsUsed: deps.api.credits } satisfies Health));

  app.get("/api/tokens", async (c) => {
    const ip = ipOf(c);
    const spent = limits.spent(ip);
    if (spent !== null) return tooMany(c, spent);
    return c.json({ candidates: (await searchTokens(scoped(ip), c.req.query("q") ?? "")).map((h) => h.candidate) } satisfies TokensResponse);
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

  app.get("/api/wallet", async (c) => {
    const wallet = walletAddress.safeParse(c.req.query("address") ?? "");
    const window = CopyWindowSchema.safeParse({ from: c.req.query("from"), to: c.req.query("to") });
    if (!wallet.success) return c.json({ error: "That isn't a Solana wallet address." }, 400);
    if (!window.success) return c.json({ error: window.error.issues[0]?.message ?? "from and to must be dates." }, 400);
    const ip = ipOf(c);
    const spent = limits.spent(ip);
    if (spent !== null) return tooMany(c, spent);
    const api = meter(scoped(ip).api, WALLET_CALL_CAP, { signal: c.req.raw.signal });
    return c.json(must(await lookupWallet(api, wallet.data, window.data, deps.now()), "the wallet's trades") satisfies WalletLookup);
  });

  app.get("/api/traders", async (c) => {
    const token = tokenAddress.safeParse(c.req.query("token") ?? "");
    if (!token.success) return c.json({ error: "That isn't a Solana token mint." }, 400);
    const ip = ipOf(c);
    const spent = limits.spent(ip);
    if (spent !== null) return tooMany(c, spent);
    const api = meter(scoped(ip).api, TRADER_CALL_CAP, { signal: c.req.raw.signal });
    return c.json(await topTraders(api, token.data, deps.now()) satisfies TopTraders);
  });
  app.post(
    "/api/scripts",
    async (c, next) => {
      const refused = limits.post(ipOf(c));
      if (refused !== null) return tooMany(c, refused);
      await next();
    },
    bodyLimit({ maxSize: MAX_SCRIPT_BYTES, onError: (c) => c.json({ error: `A script is at most ${MAX_SCRIPT_BYTES / 1024} KB.` }, 413) }),
    async (c) => {
      const body: unknown = await c.req.json().catch(() => undefined);
      const script = ScriptSchema.safeParse(body);
      if (!script.success) {
        const issue = script.error.issues[0];
        return c.json({ error: `The body is not a script${issue === undefined ? "" : `: ${issue.path.join(".") || "body"} ${issue.message}`}.` }, 400);
      }
      const id = scriptId(script.data);
      scripts.hold(id, script.data);
      return c.json({ id } satisfies ScriptSaved);
    },
  );

  /** What a run link names: a rule in `s`, a posted script's id in `script`, or a wallet to copy in `wallet`. */
  const requestOf = (c: AppContext): RunRequest | RunOutcome => {
    const invalid = (message: string): RunOutcome => ({ ok: false, error: { code: "invalid_strategy", message } });
    const pool = poolAddress.safeParse(c.req.query("pool") ?? "");
    const noPool: RunOutcome = { ok: false, error: { code: "token_not_found", message: "pool must be a Solana pool address." } };
    const address = c.req.query("wallet");
    if (address !== undefined) {
      const ask = CopyAskSchema.safeParse({ wallet: address, window: { from: c.req.query("from"), to: c.req.query("to") }, token: c.req.query("token") });
      const wallet = walletAddress.safeParse(address);
      if (!ask.success || !wallet.success) return invalid("The link needs a wallet address, a window of at most 30 days and a token mint.");
      return pool.success ? { copy: { ...ask.data, wallet: wallet.data }, pool: pool.data } : noPool;
    }
    const plan = planOf(c);
    if ("ok" in plan) return plan;
    const defaulted = DefaultedSchema.array().safeParse((c.req.query("d") ?? "").split(",").filter((x) => x !== ""));
    if (!defaulted.success) return invalid("The defaults in the link are not valid.");
    return pool.success ? { plan, defaulted: defaulted.data, pool: pool.data } : noPool;
  };

  /** The plan a run link names: a rule in `s`, or a posted script's id in `script`. */
  const planOf = (c: AppContext): Plan | RunOutcome => {
    const id = c.req.query("script");
    if (id === undefined) {
      const strategy = decodeParam(c.req.query("s") ?? "", StrategySchema);
      if (strategy === null) return { ok: false, error: { code: "invalid_strategy", message: "The strategy in the link does not decode to a valid strategy." } };
      return { kind: "rule", strategy };
    }
    const script = scripts.get(id);
    if (script === null) {
      return { ok: false, error: { code: "invalid_strategy", message: "The server does not hold a script with this id; it keeps a posted script only a while. Post it to /api/scripts again and rerun it, as running it again from the page does." } };
    }
    return { kind: "script", script };
  };

  app.get("/api/run", (c) => {
    const ip = ipOf(c);
    const slot = limits.admit(ip);
    // An EventSource cannot read a refused response, so the refusal arrives as the stream's outcome.
    if (!slot.ok) {
      return streamRun(c, heartbeatMs, () => {}, async () => ({
        type: "outcome",
        outcome: { ok: false, error: { code: "rate_limited", message: slot.message } },
      }));
    }
    return streamRun(c, heartbeatMs, slot.release, async (onProgress, signal) => {
      const request = requestOf(c);
      if ("ok" in request) return { type: "outcome", outcome: request };
      return { type: "outcome", outcome: await runPlan(scoped(ip), request, onProgress, signal) };
    });
  });

  app.all("/mcp", bodyLimit({ maxSize: MAX_MCP_BYTES, onError: (c) => c.json({ error: `An MCP request is at most ${MAX_MCP_BYTES / 1024} KB.` }, 413) }), (c) => {
    const ip = ipOf(c);
    return handleMcp(c.req.raw, { deps: scoped(ip), spent: () => limits.spent(ip), admit: () => limits.admit(ip) });
  });

  // The site's Jupiter access: same-origin, pace per client, signed-in wallet (except prices, the mode and sign-in), and bounded body.
  app.use(
    "/api/jupiter/*",
    async (c, next) => {
      const origin = c.req.header("Origin");
      if (options.publicOrigin !== null && origin !== undefined && origin !== options.publicOrigin) {
        return c.json({ code: "invalid_request", message: "Only this site may call the Jupiter proxy." }, 403);
      }
      const paced = limits.jupiter(ipOf(c));
      if (paced !== null) return c.json({ code: "invalid_request", message: paced }, 429);
      const route = c.req.path.slice("/api/jupiter".length);
      if (route !== "/price" && route !== "/mode" && !route.startsWith("/auth/") && !c.req.header("Authorization")) {
        return c.json({ code: "invalid_request", message: "Sign in with your wallet first: this call needs the access token from /auth/verify." }, 401);
      }
      await next();
    },
    bodyLimit({ maxSize: MAX_SCRIPT_BYTES, onError: (c) => c.json({ code: "invalid_request", message: `A Jupiter request is at most ${MAX_SCRIPT_BYTES / 1024} KB.` }, 413) }),
  );
  app.route("/api/jupiter", options.jupiter);

  // A wallet's balances and a rehearsal's simulation: same-origin and paced per client, since each spends mainnet RPC capacity.
  if (options.solana !== undefined) {
    app.use("/api/solana/*", async (c, next) => {
      const origin = c.req.header("Origin");
      if (options.publicOrigin !== null && origin !== undefined && origin !== options.publicOrigin) {
        return c.json({ code: "invalid_request", message: "Only this site may read Solana through this server." }, 403);
      }
      const paced = limits.solana(ipOf(c));
      if (paced !== null) return c.json({ code: "invalid_request", message: paced }, 429);
      await next();
    });
    app.route("/api/solana", options.solana);
  }

  // The grid and the similar-tokens check take a check slot each, not a run slot. Each draws every pass of its
  // programs from one run's worth of script time, so one of each per client is what keeps the shared runners free for
  // others. They are separate slots because the page loads a grid on its own after every result, and a trader may
  // switch to the tokens while it loads. The run a visitor asks for next is never refused behind either.
  app.get("/api/whatif", async (c) => {
    const id = c.req.query("run") ?? "";
    const say = c.req.query("say") ?? "";
    if (id === "" || say.trim() === "" || say.length > MAX_SENTENCE) return c.json({ error: `run must be a run id and say its sentence, at most ${MAX_SENTENCE} characters.` }, 400);
    const slot = limits.admitCheck(ipOf(c), "grid");
    if (!slot.ok) return tooMany(c, slot.message);
    try {
      const answer = await whatIf(scoped(ipOf(c)), id, say, c.req.raw.signal, checkRunMs);
      return answer === null ? c.json({ error: "No run with that id." }, 404) : c.json(answer satisfies WhatIfResponse);
    } finally {
      slot.release();
    }
  });

  app.get("/api/cohort", async (c) => {
    const id = c.req.query("run") ?? "";
    if (id === "") return c.json({ error: "run must be a run id." }, 400);
    const slot = limits.admitCheck(ipOf(c), "cohort");
    if (!slot.ok) return tooMany(c, slot.message);
    try {
      const answer = await checkCohort(scoped(ipOf(c)), id, c.req.raw.signal, checkRunMs);
      return answer === null ? c.json({ error: "No run with that id." }, 404) : c.json(answer satisfies CohortResponse);
    } finally {
      slot.release();
    }
  });

  app.get("/api/runs/:id", (c) => {
    const text = deps.store.get(c.req.param("id"));
    return text === null ? c.json({ error: "No run with that id." }, 404) : c.body(text, 200, { "content-type": "application/json; charset=utf-8" });
  });

  app.onError((error, c) => {
    // A client's hour or the month's credits ran out partway through a search or a preview.
    if (error instanceof BudgetError) return c.json({ error: error.message }, 429);
    log("server.error", { path: c.req.path, message: error.message });
    return c.json({ error: error.message }, 500);
  });
  return app;
}
