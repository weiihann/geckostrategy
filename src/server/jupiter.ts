/**
 * Proxy to Jupiter's Trigger API v2 and Price API v3. The server keeps no wallet state: the browser holds the access
 * token and sends it back on each call. JUPITER_MODE picks what the proxy does, and GET /mode says which it is:
 *
 * - `mock` (the default): every other route answers 503 `mock` and nothing is sent, so the web app plays its orders
 *   on its own mock.
 * - `rehearsal`: prices, sign-in, vault and deposit craft go to Jupiter as in live mode, so the wallet signs a real
 *   deposit, which the browser then has Solana simulate. Every /orders route answers 503 `rehearsal`, at the server
 *   as well as in the page, so no order can be placed.
 * - `live`: each call goes to Jupiter. With JUPITER_API_KEY it carries the key, which never reaches the browser, and
 *   Jupiter's keyed rate limit applies. Without one Jupiter's keyless limit applies, one call every 2 seconds, so
 *   calls take turns in a queue instead of failing.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  AddressSchema,
  CancelStartedSchema,
  ChallengeResponseSchema,
  ChallengeRequestSchema,
  ConfirmCancelRequestSchema,
  CraftedSchema,
  CraftRequestSchema,
  DcaOrderRequestSchema,
  OrderFamilySchema,
  OrderListingSchema,
  PlacedSchema,
  PriceOrderRequestSchema,
  PricesSchema,
  SessionSchema,
  VaultSchema,
  VerifyRequestSchema,
  type JupiterMode,
  type JupiterModeResponse,
  type ProxyError,
} from "../core/jupiter";

const TRIGGER = "https://api.jup.ag/trigger/v2";
const PRICE = "https://api.jup.ag/price/v3";

/** Jupiter lets a keyless caller through one call every 2 seconds. Spacing calls a little wider keeps a run of them under it. */
const KEYLESS_INTERVAL_MS = 2_200;
/** Past this wait a call is refused instead of queued, so no browser hangs on a long line. */
const MAX_QUEUE_MS = 30_000;
/** A 429 is Jupiter's gateway turning a call away before it was read, so sending it again is safe. */
const MAX_RETRIES = 2;
/** What the order routes answer on a rehearsal server. */
const REHEARSAL_MESSAGE = "This server rehearses orders: it has the wallet sign them and Solana simulate them, and places none. Set JUPITER_MODE=live to place orders.";

export interface JupiterRoutesOptions {
  readonly mode: JupiterMode;
  /** From JUPITER_API_KEY. In live mode it adds the x-api-key header and with it Jupiter's higher rate limit. */
  readonly apiKey: string | null;
  readonly fetch?: typeof fetch;
  /** The clock and the wait the queue uses. Tests move them. */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function fail(status: number, error: ProxyError): Response {
  return Response.json(error, { status });
}

/** A queue longer than MAX_QUEUE_MS. `waitMs` is how long the call would have waited. */
class LongQueue extends Error {
  constructor(readonly waitMs: number) {
    super(`queue is ${waitMs} ms long`);
  }
}

/**
 * The order calls leave in, with `now` and `sleep` injected so tests can move the clock. `take` reserves a call's
 * turn, `intervalMs` after the last one reserved, and waits for it; a turn more than MAX_QUEUE_MS away is refused
 * as the call arrives, which bounds the line however long the clock runs. `push` moves every later turn past a time,
 * which is how a 429 resets the line.
 */
interface Turns {
  take(): Promise<void>;
  push(ms: number): void;
}

function turns({ now, sleep, intervalMs }: { now: () => number; sleep: (ms: number) => Promise<void>; intervalMs: number }): Turns {
  let nextAt = 0;
  /** Calls wait in the order they reserved, so they leave in it too. */
  let line: Promise<void> = Promise.resolve();
  return {
    async take(): Promise<void> {
      const at = now();
      const slot = Math.max(nextAt, at);
      const wait = slot - at;
      if (wait > MAX_QUEUE_MS) throw new LongQueue(wait);
      nextAt = slot + intervalMs;
      const mine = line.then(async () => {
        const left = slot - now();
        if (left > 0) await sleep(left);
      });
      line = mine.catch(() => undefined);
      await mine;
    },
    push(ms: number): void {
      nextAt = Math.max(nextAt, now() + ms);
    },
  };
}

const sleepDefault = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** Removes the API key from text Jupiter echoed. An empty key means there is none, and nothing is replaced. */
const redact = (text: string, apiKey: string): string => (apiKey ? text.replaceAll(apiKey, "[redacted]") : text);

/** Jupiter errors read `{ error, details }`, or `{ code, message }` from its gateway. */
async function upstreamMessage(res: Response, apiKey: string): Promise<string> {
  const text = await res.text();
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null) {
      const error = "error" in body && typeof body.error === "string" ? body.error : "message" in body && typeof body.message === "string" ? body.message : null;
      const details = "details" in body && typeof body.details === "object" && body.details !== null ? ` ${JSON.stringify(body.details)}` : "";
      if (error) return redact(`Jupiter: ${error}${details}`, apiKey);
    }
  } catch {
    // Not JSON: fall through to the status line.
  }
  const safe = redact(text, apiKey);
  return `Jupiter answered ${res.status}${safe ? `: ${safe.slice(0, 200)}` : ""}`;
}

/** When Jupiter's sliding window frees a slot, per its x-ratelimit-reset header (Unix seconds). Null without the header. */
function resetInMs(res: Response, now: () => number): number | null {
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  return Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1_000 - now()) : null;
}

/**
 * Jupiter's history items, narrowed to the orders the browser reads: `state` is a price order's orderState or a DCA
 * order's displayState. Each page ends in OrderListingSchema, so the browser's contract checks what goes out.
 */
const HistoryPage = <T extends z.ZodType>(item: T) =>
  z.object({ orders: z.array(item), pagination: z.object({ total: z.number(), limit: z.number(), offset: z.number() }) });
const ListedPriceOrder = HistoryPage(
  z.object({
    id: z.string().min(1),
    orderState: z.string().min(1),
    inputMint: AddressSchema,
    outputMint: AddressSchema,
    initialInputAmount: z.string(),
    remainingInputAmount: z.string().optional(),
    triggerPriceUsd: z.number().positive().optional(),
    expiresAt: z.number().nullable().optional(),
  }),
)
  .transform((page) => ({
    pagination: page.pagination,
    orders: page.orders.map(({ id, orderState, inputMint, outputMint, initialInputAmount, remainingInputAmount, triggerPriceUsd, expiresAt }): z.input<typeof OrderListingSchema>["orders"][number] => ({
      id,
      state: orderState,
      inputMint,
      outputMint,
      inputAmount: initialInputAmount,
      remainingInputAmount,
      triggerPriceUsd,
      expiresAt,
    })),
  }))
  .pipe(OrderListingSchema);
const ListedDcaOrder = HistoryPage(
  z.object({
    id: z.string().min(1),
    displayState: z.string().min(1),
    inputMint: AddressSchema,
    outputMint: AddressSchema,
    inputAmountInitial: z.string(),
    inputAmountRemaining: z.string().optional(),
  }),
)
  .transform((page) => ({
    pagination: page.pagination,
    orders: page.orders.map(({ id, displayState, inputMint, outputMint, inputAmountInitial, inputAmountRemaining }): z.input<typeof OrderListingSchema>["orders"][number] => ({
      id,
      state: displayState,
      inputMint,
      outputMint,
      inputAmount: inputAmountInitial,
      remainingInputAmount: inputAmountRemaining,
    })),
  }))
  .pipe(OrderListingSchema);

export function jupiterRoutes({ mode, apiKey, fetch: send = fetch, now = Date.now, sleep = sleepDefault }: JupiterRoutesOptions): Hono {
  const app = new Hono();
  // Every mode answers this, so the page knows whether it may place, rehearse, or play on its mock.
  app.get("/mode", (c) => c.json({ mode } satisfies JupiterModeResponse));
  if (mode === "mock") {
    app.all("*", () => fail(503, { code: "mock", message: "This server runs Jupiter in mock mode, so it places no orders. Set JUPITER_MODE=live to turn them on." }));
    return app;
  }

  // The key as a string, so the error paths need no null check: empty means keyless, and nothing is redacted.
  const key = apiKey ?? "";
  const queue: Turns = turns({ now, sleep, intervalMs: apiKey ? 0 : KEYLESS_INTERVAL_MS });
  const headers = (c: Context, json: boolean): Record<string, string> => {
    const out: Record<string, string> = {};
    if (apiKey) out["x-api-key"] = apiKey;
    if (json) out["Content-Type"] = "application/json";
    const auth = c.req.header("Authorization");
    if (auth) out.Authorization = auth;
    return out;
  };

  /**
   * Calls Jupiter once its turn comes, sending again when Jupiter's gateway turns the call away for rate, and answers
   * with its response parsed by `schema`, or Jupiter's status and message.
   */
  const relay = async <T,>(c: Context, url: string, init: { method: "GET" | "POST"; body?: unknown }, schema: z.ZodType<T>): Promise<Response> => {
    try {
      await queue.take();
    } catch (e) {
      if (e instanceof LongQueue) return fail(503, { code: "upstream", message: `Jupiter is taking this server's calls slowly. Try again in ${Math.ceil(e.waitMs / 1000)} seconds.` });
      throw e;
    }
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await send(url, {
          method: init.method,
          headers: headers(c, init.body !== undefined),
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
      } catch (e) {
        return fail(502, { code: "upstream", message: redact(`Jupiter could not be reached: ${e instanceof Error ? e.message : String(e)}`, key) });
      }
      const reset = resetInMs(res, now);
      if (res.status !== 429) {
        // The last slot of Jupiter's window is spent, so later calls wait for one to free. This one has its answer.
        if (Number(res.headers.get("x-ratelimit-remaining")) <= 0 && reset !== null) queue.push(reset);
        break;
      }
      await res.text();
      // Jupiter's gateway turned the call away: nothing more is sent until its window frees, and at least one interval.
      queue.push(Math.max(reset ?? 0, KEYLESS_INTERVAL_MS));
      if (attempt === MAX_RETRIES) return fail(429, { code: "upstream", message: "Jupiter is limiting this server's calls. Try again in a minute." });
      try {
        await queue.take();
      } catch (e) {
        if (!(e instanceof LongQueue)) throw e;
        return fail(429, { code: "upstream", message: `Jupiter is limiting this server's calls. Try again in ${Math.ceil(e.waitMs / 1000)} seconds.` });
      }
    }
    if (!res.ok) return fail(res.status, { code: "upstream", message: await upstreamMessage(res, key) });
    const parsed = schema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(502, { code: "upstream", message: `Jupiter answered in a shape GeckoStrategy does not know${issue ? ` (${issue.path.join(".") || "body"})` : ""}.` });
    }
    return Response.json(parsed.data);
  };

  /** Parses the request body with `schema`, or answers 400 naming the first bad field. */
  const body = async <T,>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; response: Response }> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (parsed.success) return { ok: true, data: parsed.data };
    const issue = parsed.error.issues[0];
    return { ok: false, response: fail(400, { code: "invalid_request", message: issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request." }) };
  };

  app.get("/price", (c) => {
    const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean);
    if (ids.length === 0 || ids.length > 50) return fail(400, { code: "invalid_request", message: "ids: give 1 to 50 mints, comma separated." });
    if (ids.some((id) => !AddressSchema.safeParse(id).success)) return fail(400, { code: "invalid_request", message: "ids: every id must be a Solana mint address." });
    return relay(c, `${PRICE}?ids=${ids.map(encodeURIComponent).join(",")}`, { method: "GET" }, PricesSchema);
  });

  app.post("/auth/challenge", async (c) => {
    const req = await body(c, ChallengeRequestSchema);
    if (!req.ok) return req.response;
    return relay(c, `${TRIGGER}/auth/challenge`, { method: "POST", body: { walletPubkey: req.data.walletPubkey, type: "message" } }, ChallengeResponseSchema);
  });

  app.post("/auth/verify", async (c) => {
    const req = await body(c, VerifyRequestSchema);
    if (!req.ok) return req.response;
    const { walletPubkey, signature } = req.data;
    return relay(c, `${TRIGGER}/auth/verify`, { method: "POST", body: { type: "message", walletPubkey, signature, authMode: "access_refresh" } }, SessionSchema);
  });

  // One vault per wallet. GET /vault answers 404 until GET /vault/register creates it.
  app.post("/vault", async (c) => {
    const existing = await relay(c, `${TRIGGER}/vault`, { method: "GET" }, VaultSchema);
    if (existing.status !== 404) return existing;
    return relay(c, `${TRIGGER}/vault/register`, { method: "GET" }, VaultSchema);
  });

  app.post("/deposit/craft", async (c) => {
    const req = await body(c, CraftRequestSchema);
    if (!req.ok) return req.response;
    return relay(c, `${TRIGGER}/deposit/craft`, { method: "POST", body: req.data }, CraftedSchema);
  });

  // A rehearsal places nothing, whatever page asks: every order route is closed here as well as in the drawer.
  if (mode === "rehearsal") {
    app.all("/orders/*", () => fail(503, { code: "rehearsal", message: REHEARSAL_MESSAGE }));
    return app;
  }

  app.post("/orders/price", async (c) => {
    const req = await body(c, PriceOrderRequestSchema);
    if (!req.ok) return req.response;
    return relay(c, `${TRIGGER}/orders/price`, { method: "POST", body: req.data }, PlacedSchema);
  });

  app.post("/orders/dca", async (c) => {
    const req = await body(c, DcaOrderRequestSchema);
    if (!req.ok) return req.response;
    return relay(c, `${TRIGGER}/orders/dca`, { method: "POST", body: req.data }, PlacedSchema);
  });

  // The wallet's orders, newest first. DCA orders have their own history, under its own path.
  app.get("/orders/:family", (c) => {
    const family = OrderFamilySchema.safeParse(c.req.param("family"));
    if (!family.success) return fail(404, { code: "invalid_request", message: "Orders are price or dca." });
    return family.data === "price"
      ? relay(c, `${TRIGGER}/orders/history`, { method: "GET" }, ListedPriceOrder)
      : relay(c, `${TRIGGER}/orders/history/dca`, { method: "GET" }, ListedDcaOrder);
  });

  app.post("/orders/:family/cancel/:id", (c) => {
    const family = OrderFamilySchema.safeParse(c.req.param("family"));
    if (!family.success) return fail(404, { code: "invalid_request", message: "Orders are price or dca." });
    return relay(c, `${TRIGGER}/orders/${family.data}/cancel/${encodeURIComponent(c.req.param("id"))}`, { method: "POST" }, CancelStartedSchema);
  });

  app.post("/orders/:family/confirm-cancel/:id", async (c) => {
    const family = OrderFamilySchema.safeParse(c.req.param("family"));
    if (!family.success) return fail(404, { code: "invalid_request", message: "Orders are price or dca." });
    const req = await body(c, ConfirmCancelRequestSchema);
    if (!req.ok) return req.response;
    return relay(c, `${TRIGGER}/orders/${family.data}/confirm-cancel/${encodeURIComponent(c.req.param("id"))}`, { method: "POST", body: req.data }, PlacedSchema);
  });

  return app;
}
