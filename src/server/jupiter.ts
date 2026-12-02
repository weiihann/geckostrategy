/**
 * Proxy to Jupiter's Trigger API v2 and Price API v3. The server adds the API key so it never reaches the browser,
 * and keeps no wallet state: the browser holds the access token and sends it back on each call.
 */
import { Hono, type Context } from "hono";
import type { z } from "zod";
import {
  AddressSchema,
  CancelStartedSchema,
  ChallengeRequestSchema,
  ChallengeResponseSchema,
  ConfirmCancelRequestSchema,
  CraftedSchema,
  CraftRequestSchema,
  DcaOrderRequestSchema,
  OrderFamilySchema,
  PlacedSchema,
  PriceOrderRequestSchema,
  PricesSchema,
  SessionSchema,
  VaultSchema,
  VerifyRequestSchema,
  type ProxyError,
} from "../core/jupiter";

const TRIGGER = "https://api.jup.ag/trigger/v2";
const PRICE = "https://api.jup.ag/price/v3";

export interface JupiterRoutesOptions {
  /** From JUPITER_API_KEY. Null answers every route with 503 `no_key`. */
  readonly apiKey: string | null;
  readonly fetch?: typeof fetch;
}

function fail(status: number, error: ProxyError): Response {
  return Response.json(error, { status });
}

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

export function jupiterRoutes({ apiKey, fetch: send = fetch }: JupiterRoutesOptions): Hono {
  const app = new Hono();
  if (apiKey === null) {
    app.all("*", () => fail(503, { code: "no_key", message: "This server has no Jupiter API key, so it can't place orders. Set JUPITER_API_KEY to turn them on." }));
    return app;
  }

  const headers = (c: Context, json: boolean): Record<string, string> => {
    const out: Record<string, string> = { "x-api-key": apiKey };
    if (json) out["Content-Type"] = "application/json";
    const auth = c.req.header("Authorization");
    if (auth) out.Authorization = auth;
    return out;
  };

  /** Calls Jupiter and answers with its response parsed by `schema`, or Jupiter's status and message. */
  const relay = async <T,>(c: Context, url: string, init: { method: "GET" | "POST"; body?: unknown }, schema: z.ZodType<T>): Promise<Response> => {
    let res: Response;
    try {
      res = await send(url, {
        method: init.method,
        headers: headers(c, init.body !== undefined),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch (e) {
      return fail(502, { code: "upstream", message: redact(`Jupiter could not be reached: ${e instanceof Error ? e.message : String(e)}`, apiKey) });
    }
    if (!res.ok) return fail(res.status, { code: "upstream", message: await upstreamMessage(res, apiKey) });
    const parsed = schema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) return fail(502, { code: "upstream", message: "Jupiter answered in a shape GeckoStrategy does not know." });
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
