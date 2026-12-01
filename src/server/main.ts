import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openClient } from "../ingest/client";
import { readApiKey } from "../ingest/config";
import { openStore } from "../ingest/store";
import { createBacktester } from "../engine/backtest";
import { createApp } from "./app";
import { readSolanaConfig } from "./solana";
import { createService } from "./service";
import { openRunStore } from "./store";

const port = Number(process.env.PORT ?? 8787);
const dbPath = process.env.DB_PATH ?? "data/coingecko.sqlite";
mkdirSync(dirname(dbPath), { recursive: true });

const client = openClient({
  dbPath,
  apiKey: readApiKey(process.env),
  maxCredits: Number(process.env.MAX_CREDITS_PER_PROCESS ?? 20_000),
});
const runs = openRunStore(dbPath);
const store = openStore(dbPath);
const service = createService({
  runs,
  client,
  store,
  backtester: createBacktester({ client, store }),
  solana: await readSolanaConfig(process.env),
  publicUrl: process.env.PUBLIC_URL ?? `http://localhost:${port}`,
});
const app = createApp(service, { skill: await Bun.file("skill/SKILL.md").text() });

// On a server without systemd, RECORDER=1 keeps the pool universe growing from inside this process.
if (process.env.RECORDER === "1") {
  setInterval(
    () => Bun.spawn(["bun", "run", "scripts/record-pools.ts", "2"], { stdout: "ignore", stderr: "inherit" }),
    3_600_000,
  );
}

const index = "dist/web/index.html";
/** Static files from dist/web, with index.html for paths that carry no extension, so the SPA routes work. */
function spa(request: Request): Response {
  const path = new URL(request.url).pathname;
  const file = `dist/web${path === "/" ? "/index.html" : path}`;
  if (request.method === "GET" && existsSync(file)) return new Response(Bun.file(file));
  if (request.method === "GET" && existsSync(index) && !path.includes(".")) {
    return new Response(Bun.file(index), { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  return new Response("Not found. The UI is not built. Run bun run build:web, or use bun run dev:web on port 5173.", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

Bun.serve({
  port,
  routes: {
    "/api/*": app.fetch,
    "/mcp": app.fetch,
    "/skill.md": app.fetch,
    "/*": spa,
  },
});
console.log(`GeckoStrategy listening on http://localhost:${port} (db ${dbPath}, payer ${service.solana.payer === null ? "absent" : "configured"})`);
