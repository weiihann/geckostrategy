import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openClient } from "../ingest/client";
import { readApiKey } from "../ingest/config";
import { log } from "../ingest/log";
import { createApp } from "./app";
import { jupiterRoutes } from "./jupiter";
import { openSavedStore } from "./store";

const port = Number(process.env.PORT ?? 8787);
// scripts/record-pools.ts writes recorded_pools into data/coingecko.sqlite, and the stress test reads them there.
const dbPath = "data/coingecko.sqlite";
mkdirSync(dirname(dbPath), { recursive: true });

const api = openClient({ dbPath, apiKey: readApiKey(process.env), maxCredits: Number(process.env.MAX_CREDITS_PER_PROCESS ?? 20_000) });
const store = openSavedStore(dbPath);
const app = createApp(
  { api, store, dbPath, now: Date.now, publicUrl: process.env.PUBLIC_URL || `http://localhost:${port}` },
  { skill: await Bun.file("skill/SKILL.md").text(), jupiter: jupiterRoutes({ apiKey: process.env.JUPITER_API_KEY || null }) },
);

// On a host without the systemd timer, RECORDER=1 keeps the stress universe growing from inside this process. Two
// hours per pass overlap, so a late pass still records every pool; the insert ignores pools it already has.
if (process.env.RECORDER === "1") {
  const record = () => Bun.spawn(["bun", "run", "scripts/record-pools.ts", "2"], { stdout: "ignore", stderr: "inherit" });
  record();
  setInterval(record, 3_600_000);
}

const index = "dist/web/index.html";
/** Static files from dist/web, with index.html for paths that carry no dot, so the SPA's routes such as /r/<id> load. */
function spa(request: Request): Response {
  const path = new URL(request.url).pathname;
  const file = `dist/web${path === "/" ? "/index.html" : path}`;
  if (!path.includes("..") && existsSync(file)) return new Response(Bun.file(file));
  if (existsSync(index) && !path.includes(".")) return new Response(Bun.file(index), { headers: { "content-type": "text/html; charset=utf-8" } });
  return new Response("Not found. Build the web app with bun run build:web, or use bun run dev:web on port 5173.", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

Bun.serve({
  port,
  // Runs and stress tests stream for longer than Bun's default 10 seconds of quiet between events.
  idleTimeout: 255,
  routes: {
    "/api/*": app.fetch,
    "/mcp": app.fetch,
    "/skill.md": app.fetch,
    "/*": spa,
  },
});
log("server.listening", { port, dbPath, recorder: process.env.RECORDER === "1", jupiter: Boolean(process.env.JUPITER_API_KEY) });
