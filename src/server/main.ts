import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { openClient } from "../ingest/client";
import { readApiKey } from "../ingest/config";
import { log } from "../ingest/log";
import { createApp } from "./app";
import { jupiterModeOf } from "../core/jupiter";
import { jupiterRoutes } from "./jupiter";
import { feeReader } from "./fees";
import { PUBLIC_MAINNET_RPC, solanaRpc, solanaRoutes } from "./solana";
import { renderIndexHtml } from "./share";
import { openSavedStore } from "./store";
import { z } from "zod";

const port = Number(process.env.PORT ?? 8787);
/** Links the connector hands a trader open the web app here. */
if (!process.env.PUBLIC_URL && process.env.NODE_ENV === "production") {
  throw new Error("Set PUBLIC_URL to the app's public address, or connector links point at localhost.");
}
const publicUrl = z.url().parse(process.env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, "");
/** Mock unless JUPITER_MODE names another mode, so no deployment places real orders by leaving it out. */
const jupiterMode = jupiterModeOf(process.env.JUPITER_MODE);
/** Where the server reads Solana mainnet for a wallet. A provider's URL can carry its key, so it is never logged. */
const solanaRpcUrl = z.url().parse(process.env.SOLANA_MAINNET_RPC_URL?.trim() || PUBLIC_MAINNET_RPC);
const dbPath = "data/coingecko.sqlite";
mkdirSync(dirname(dbPath), { recursive: true });

const api = openClient({
  dbPath,
  apiKey: readApiKey(process.env),
  maxCredits: Number(process.env.MAX_CREDITS_PER_PROCESS ?? 20_000),
  maxCreditsPerMonth: Number(process.env.MAX_CREDITS_PER_MONTH ?? 300_000),
});
const store = openSavedStore(dbPath);
const app = createApp(
  { api, store, fees: feeReader({ rpc: solanaRpc(solanaRpcUrl), store }), now: Date.now, publicUrl },
  {
    // In mock mode every proxy route but /mode answers `mock`, and the web app places its orders on a mock instead.
    jupiter: jupiterRoutes({ mode: jupiterMode, apiKey: process.env.JUPITER_API_KEY || null }),
    // What a connected wallet holds, and what a signed deposit would do. Both only read the chain.
    solana: solanaRoutes({ rpcUrl: solanaRpcUrl }),
    publicOrigin: process.env.PUBLIC_URL ? new URL(publicUrl).origin : null,
    // Fly sets FLY_APP_NAME on its machines, and only behind Fly's proxy is fly-client-ip the caller's address.
    trustFlyClientIp: Boolean(process.env.FLY_APP_NAME),
  },
);

const index = "dist/web/index.html";
/** Static files from dist/web, with index.html for paths that carry no dot, so a reload of the SPA always loads. */
function serveIndex(request: Request): Response {
  const html = readFileSync(index, "utf8");
  const runId = new URL(request.url).searchParams.get("run");
  return new Response(renderIndexHtml(html, runId, store), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function spa(request: Request): Response {
  const path = new URL(request.url).pathname;
  if (path === "/" || path === "/index.html") {
    if (existsSync(index)) return serveIndex(request);
  } else {
    const file = `dist/web${path}`;
    if (!path.includes("..") && existsSync(file)) return new Response(Bun.file(file));
    if (existsSync(index) && !path.includes(".")) return serveIndex(request);
  }
  return new Response("Not found. Build the web app with bun run build:web, or use bun run dev:web on port 5173.", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

const withIp = (request: Request, server: Bun.Server<undefined>) => app.fetch(request, { ip: server.requestIP(request)?.address });

Bun.serve({
  port,
  // Streams send a comment every 15 seconds; this only has to outlast that.
  idleTimeout: 60,
  routes: {
    "/api/*": withIp,
    // A tool call answers once, when the run is done, with nothing sent before it, so it may stay quiet past the minute.
    "/mcp": (request, server) => {
      server.timeout(request, 300);
      return withIp(request, server);
    },
    "/*": spa,
  },
});
log("server.listening", { port, dbPath, jupiter: jupiterMode });
