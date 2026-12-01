import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { SERIES, SNAPSHOT_ONLY } from "../core/spec";
import type { Service } from "./service";
import { summarize } from "./service";

const SPEC_REFERENCE = `Required fields are marked [required], everything else is optional.
{
  "name": "[required] string, up to 60 characters",
  "universe": {
    "dex": "[required] an array of DEX names, today always [\"pumpswap\"]",
    "created_after": "[required] first pool creation time to include: YYYY-MM-DD or an ISO datetime such as 2026-12-02T14:00:00Z",
    "created_before": "[required] exclusive end of the creation window, same formats, strictly after created_after, at most 3 days later",
    "eligibility": "optional expression, a pool can only be entered while it is true"
  },
  "entry": {
    "bar": "optional, 1m (default), 5m or 15m",
    "expr": "[required] entry signal, true to enter on a later bar",
    "min_age_bars": "[required] bars the pool must have existed, 1 or more",
    "latency_bars": "[required] bars between decision and fill, 1 or more"
  },
  "exits": {
    "take_profit": "optional list of { profit_pct, size_pct }, sizes add up to at most 100",
    "stop_pct": "[required] loss in percent that closes the position",
    "trailing_stop_pct": "optional drop from the highest close that closes the position",
    "time_stop_bars": "[required] bars after entry at which whatever is left is closed. Every rule has one, a memecoin position must not be held forever. Choose the longest hold the trader would accept"
  },
  "sizing": { "size_usd": "[required] USD per entry", "max_open": "[required] positions open at once, 1 or more" }
}
Expressions use only these point-in-time series: ${Object.keys(SERIES).join(", ")}.
Functions: min, max, abs, log, sqrt, round, avg(series, n), maxv(series, n), minv(series, n), change(series, n).
Example entry.expr: "close > open and volume_usd > 1000 and age_bars >= 3".
Refused on purpose, because they exist only as today's snapshot and would leak the future into the backtest: ${Object.keys(SNAPSHOT_ONLY).join(", ")}. When a client asks for one, say it cannot be backtested honestly and offer a point-in-time series instead.
Windows: at most 3 days of pool creation per run. Pools are PumpSwap pools created in the window. Use a one hour window for a quick test.
A complete valid spec:
{"name":"First green candle with volume","universe":{"dex":["pumpswap"],"created_after":"2026-12-01T16:00:00Z","created_before":"2026-12-01T17:00:00Z"},"entry":{"bar":"1m","expr":"close > open and volume_usd > 1000 and age_bars >= 3","min_age_bars":3,"latency_bars":1},"exits":{"take_profit":[{"profit_pct":50,"size_pct":100}],"stop_pct":20,"time_stop_bars":120},"sizing":{"size_usd":20,"max_open":5}}`;

/** Handles one MCP request. Stateless: a new server and transport per request. */
export async function handleMcp(service: Service, request: Request): Promise<Response> {
  const server = new McpServer({ name: "geckostrategy", version: "0.1.0" });
  const json = (value: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  });

  server.registerTool(
    "describe_spec",
    {
      description: `Validates a GeckoStrategy strategy spec and returns it as plain English. Call this before run_backtest. On a refused spec it explains every field that is wrong, including why a snapshot-only CoinGecko field cannot be used.\nSpec shape:${SPEC_REFERENCE}`,
      inputSchema: { spec: z.unknown() },
    },
    async ({ spec }) => {
      const checked = service.validate(spec);
      return json(
        checked.ok
          ? { valid: true, spec_hash: checked.specHash, description: checked.description, spec: checked.spec }
          : { valid: false, errors: checked.errors },
      );
    },
  );

  server.registerTool(
    "run_backtest",
    {
      description: `Runs a backtest of a strategy spec on real Solana PumpSwap pool history with the fee and impact the pool really charged. Returns the verdict as gross against net, a data-quality strip, a training result, and a holdout that stays locked until the spec hash is committed in a Solana memo. Results are labeled as GeckoStrategy computation. Market data is by CoinGecko API.\nSpec shape:${SPEC_REFERENCE}`,
      inputSchema: { spec: z.unknown(), lineage_id: z.string().optional() },
    },
    async ({ spec, lineage_id }) => {
      const started = await service.startRun(spec, { lineageId: lineage_id ?? null });
      if (!started.ok) return json({ valid: false, errors: started.errors });
      const run = await service.awaitRun(started.run.id, 45_000);
      const result = service.runs.result(run.id);
      if (run.status === "error") return json({ run_id: run.id, status: "error", error: run.error });
      if (result === null) {
        return json({ run_id: run.id, status: run.status, note: "still running. Call get_result with run_id in a minute.", url: `${service.publicUrl}/?run=${run.id}` });
      }
      return json({ run_id: run.id, status: "done", ...summarize(result, service.publicUrl) });
    },
  );

  server.registerTool(
    "get_result",
    {
      description:
        "Returns the result of a finished run: verdict, data quality, holdout state, concentration and the first fills. If the run is still going, says so.",
      inputSchema: { run_id: z.string() },
    },
    async ({ run_id }) => {
      const run = service.runs.get(run_id);
      if (run === null) return json({ error: `run ${run_id} not found` });
      const result = service.runs.result(run_id);
      if (run.status === "error") return json({ run_id, status: "error", error: run.error });
      if (result === null) return json({ run_id, status: run.status, note: "still running" });
      return json({ run_id, status: "done", ...summarize(result, service.publicUrl) });
    },
  );

  // Stateless: no session id is issued, so a fresh transport per request is safe.
  const { sessionIdGenerator, ...rest } = { sessionIdGenerator: undefined as (() => string) | undefined, enableJsonResponse: true };
  const transport = new WebStandardStreamableHTTPServerTransport({ ...rest, ...(sessionIdGenerator === undefined ? {} : { sessionIdGenerator }) });
  await server.connect(transport);
  return transport.handleRequest(request);
}
