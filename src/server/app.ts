import { Hono } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { SpecObjectSchema } from "../core/spec";
import { parseWallet } from "../ingest/coingecko";
import { handleMcp } from "./mcp";
import { replayWallet } from "./replay";
import type { Service } from "./service";

const RunBody = z.object({ spec: z.unknown(), lineage_id: z.string().nullish() });
const UnlockBody = z.object({ signature: z.string().nullish(), wallet: z.string().nullish() });
const ReplayBody = z.object({ wallet: z.string(), spec_hash: z.string() });

export function createApp(service: Service, files: { skill: string }) {
  const app = new Hono();
  app.use("/api/*", cors({ origin: "*" }));
  app.use("/mcp", cors({ origin: "*", allowHeaders: ["content-type", "mcp-session-id", "accept", "last-event-id"] }));

  app.get("/api/health", (c) =>
    c.json({ ok: true, engine: service.backtester.datasetVersion(), payer: service.solana.payer !== null }),
  );

  app.get("/api/schema", (c) => c.json(z.toJSONSchema(SpecObjectSchema)));

  app.get("/skill.md", (c) => c.text(files.skill, 200, { "content-type": "text/markdown; charset=utf-8" }));

  app.get("/api/runs", (c) => c.json(service.runs.list(50)));

  app.post("/api/runs", async (c) => {
    const body = RunBody.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: body.error.issues.map((i) => i.message).join("; ") }, 400);
    const started = await service.startRun(body.data.spec, { lineageId: body.data.lineage_id ?? null });
    if (!started.ok) return c.json({ error: "invalid spec", errors: started.errors }, 422);
    return c.json(started.run, 202);
  });

  app.get("/api/runs/:id", (c) => {
    const run = service.runs.get(c.req.param("id"));
    return run === null ? c.json({ error: "not found" }, 404) : c.json(run);
  });

  app.get("/api/runs/:id/result", (c) => {
    const result = service.runs.result(c.req.param("id"));
    return result === null ? c.json({ error: "no result yet" }, 404) : c.json(result);
  });

  app.post("/api/runs/:id/unlock", async (c) => {
    const body = UnlockBody.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "bad body" }, 400);
    const outcome = await service.unlock(c.req.param("id"), { signature: body.data.signature ?? null, wallet: body.data.wallet ?? null });
    if (!outcome.ok) {
      return c.json({ error: outcome.error, memo: outcome.memo ?? null }, 409);
    }
    return c.json(outcome);
  });

  app.post("/api/replay", async (c) => {
    const body = ReplayBody.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "wallet and spec_hash are required" }, 400);
    const wallet = parseWallet(body.data.wallet);
    const run = service.runs.list(500).find((r) => r.spec_hash === body.data.spec_hash);
    if (run === undefined) return c.json({ error: "no run with that spec hash" }, 404);
    const pnl = await replayWallet(service, { wallet, spec: run.spec, specHash: run.spec_hash, days: 30 });
    return c.json(pnl);
  });

  app.all("/mcp", (c) => handleMcp(service, c.req.raw));

  app.onError((error, c) => c.json({ error: error.message }, 500));
  return app;
}
