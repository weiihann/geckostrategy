import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Candle } from "../core/result";
import { buildGuide } from "../script/guide";
import { readLabUrl } from "../../web/src/labUrl";
import { RunResultSchema, ScriptSavedSchema } from "../../web/src/data/wire";
import { AUTHORS } from "../../web/src/components/Authorship";
import type { RunResult } from "../core/result";
import { authorOf } from "../script/author";
import { createApp, type Bindings } from "./app";
import { fixtureDeps, ohlcvBody, poolBody, tokenData } from "./fixture";

const POOL = "P".repeat(43);
const OTHER_POOL = "Q".repeat(43);
const TOKEN = "T".repeat(43);
const NOW = Date.UTC(2026, 10, 2, 10, 30);
const HOUR0 = Math.floor(NOW / 3_600_000) * 3_600 - 24 * 3_600;
/** A day of flat candles, a rise from the ninth hour, and no pool trades. */
const HOURLY: Candle[] = Array.from({ length: 24 }, (_, i): Candle => {
  const p = i < 8 ? 1 : 1.2;
  return [HOUR0 + i * 3_600, p, p * 1.01, p * 0.99, p, 100];
});

const TRADER = `export default function onBar(t) {
  if (t.position === null && t.positions === 0 && t.bars.length >= 3) t.buy({ tag: "early-buy" });
  if (t.position !== null && t.bars.length >= 12) t.sell({ tag: "time-exit" });
}`;
const THROWER = `export default function onBar(t) {
  if (t.bars.length >= 2) throw new Error("no such indicator");
}`;

/** An MCP client connected through the real streamable-HTTP transport to the app, on fixture CoinGecko answers. */
async function connect() {
  const calls: string[] = [];
  const deps = fixtureDeps((url) => {
    calls.push(url.pathname);
    const path = url.pathname.replace("/api/v3/onchain/networks/solana", "");
    if (url.pathname === "/api/v3/onchain/pools/megafilter") return { data: [] };
    if (path === `/tokens/${TOKEN}/info`) return { data: { attributes: { address: TOKEN, categories: ["Dog"] } } };
    if (path === `/pools/${POOL}`) return poolBody({ pool: POOL, token: TOKEN, createdAt: NOW - 86_400_000 * 30, name: "TEST / SOL", feePercent: "0.25", reserveUsd: "100000" });
    if (path === `/pools/${OTHER_POOL}`) return poolBody({ pool: OTHER_POOL, token: TOKEN, createdAt: NOW - 86_400_000 * 30, name: "TEST / USDC", feePercent: "0.25", reserveUsd: "100000" });
    if (path === `/tokens/${TOKEN}`) return { data: tokenData({ token: TOKEN, symbol: "TEST", name: "Test", supply: "1000000" }) };
    if (path === `/pools/${POOL}/ohlcv/hour` || path === `/pools/${OTHER_POOL}/ohlcv/hour`) return ohlcvBody(HOURLY.filter((c) => c[0] <= Number(url.searchParams.get("before_timestamp"))));
    if (path === `/pools/${POOL}/trades/range` || path === `/pools/${OTHER_POOL}/trades/range`) return { data: [], meta: { next_cursor: null } };
    return null;
  }, NOW);
  const app = createApp(deps, { trustFlyClientIp: false, jupiter: new Hono(), publicOrigin: null });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("https://gecko.test/mcp"), { fetch: async (url, init) => app.request(url, init, { ip: "10.0.0.7" }) }));
  const call = async (name: string, args: Record<string, unknown>) => CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  return { app, client, call, calls };
}

const textOf = (result: z.infer<typeof CallToolResultSchema>) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
/** The label the lab puts on a run's program. */
const labelOf = (result: RunResult): string => {
  if (result.plan.kind !== "script") throw new Error("Not a script run.");
  return AUTHORS[authorOf(result.plan.script, result.arrivedVia)].label;
};

const Summary = z.object({
  run_id: z.string(),
  link: z.string(),
  result: z.object({
    trades: z.number(),
    pnl_pct: z.number(),
    buy_and_hold_pct: z.number(),
    max_underwater_hours: z.number().nullable(),
    worst_trade_pct: z.number().nullable(),
    top_trade_share_pct: z.number().nullable(),
  }),
  baseline: z.object({ trials: z.number(), median_pct: z.number(), beat_pct: z.number(), summary: z.string() }).nullable(),
  splits: z
    .object({
      boundary: z.string(),
      single_winning_window: z.string().nullable(),
      windows: z.array(
        z.object({
          from: z.string(),
          to: z.string(),
          regime: z.enum(["up", "down", "flat"]),
          pnl_pct: z.number(),
          buy_and_hold_pct: z.number(),
          versus_hold_pct: z.number(),
          trades: z.number(),
        }),
      ),
    })
    .nullable(),
  fills: z.array(z.object({ side: z.string(), tag: z.string().nullable() })),
  credits_spent: z.number(),
  attribution: z.string(),
});
const Cohort = z.object({
  run_id: z.string(),
  summary: z.object({ tested: z.number(), beat_holding: z.number(), survivorship_gap: z.string() }),
  rows: z.array(z.object({ symbol: z.string(), status: z.string() })),
  limits: z.string(),
});

const program = (source: string) => ({
  token: "TEST",
  pool: POOL,
  source,
  summary: ["Buys at the third bar and sells nine hours later."],
  assumptions: [],
  period: { type: "last_days", days: 1 },
});

/** What run_program builds from `program(TRADER)`: the same program, as the page posts it. */
const SCRIPT = { token: "TEST", source: TRADER, summary: ["Buys at the third bar and sells nine hours later."], assumptions: [], size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 1 } };

/** The app `createApp` returns, which takes a client's address with each request. */
type App = Hono<{ Bindings: Bindings }>;
/** One call to a connector tool, as an MCP client makes it. */
type Call = (name: string, args: Record<string, unknown>) => Promise<z.infer<typeof CallToolResultSchema>>;

/** The stored run behind a link, as the lab reads it. */
async function read(app: App, id: string): Promise<RunResult> {
  return RunResultSchema.parse(await (await app.request(`/api/runs/${id}`)).json());
}

/** The connector's run of `program(TRADER)` on an app, read back as the lab reads the run behind the link it handed back. */
async function fromAgent(app: App, call: Call): Promise<RunResult> {
  const summary = Summary.parse((await call("run_program", program(TRADER))).structuredContent);
  return read(app, summary.run_id);
}

/** The page's run of `SCRIPT` on an app: it posts the program, with nothing that says who wrote it, runs it by id, and reads the stored run back. */
async function fromPage(app: App): Promise<RunResult> {
  const ip = { ip: "10.0.0.7" };
  const posted = await app.request("/api/scripts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(SCRIPT) }, ip);
  const { id } = ScriptSavedSchema.parse(await posted.json());
  const stream = await (await app.request(`/api/run?script=${id}&pool=${POOL}`, undefined, ip)).text();
  const last = stream.split("\n").filter((line) => line.startsWith("data: ")).at(-1);
  if (last === undefined) throw new Error("The run stream ended without an outcome.");
  const outcome = z.object({ outcome: z.object({ ok: z.literal(true), result: z.object({ id: z.string() }) }) }).parse(JSON.parse(last.slice("data: ".length)));
  return read(app, outcome.outcome.result.id);
}

describe("the MCP connector", () => {
  test("lists its six tools", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["compare_runs", "describe_toolkit", "get_run", "run_program", "search_tokens", "test_cohort"]);
  });

  test("describe_toolkit is exactly the guide built for a model, with the whole toolkit in it", async () => {
    const { call } = await connect();
    const text = textOf(await call("describe_toolkit", {}));
    expect(text).toContain(readFileSync("src/script/toolkit.ts", "utf8"));
    expect(text).toBe(buildGuide(readFileSync("src/script/toolkit.ts", "utf8")));
  });

  test("run_program returns the result, the tagged fills and a link the lab restores", async () => {
    const { call } = await connect();
    const result = await call("run_program", program(TRADER));
    expect(result.isError).toBeFalsy();
    const summary = Summary.parse(result.structuredContent);
    expect(summary.result.trades).toBe(1);
    // A 20% rise, less the fee and price impact on both swaps.
    expect(summary.result.pnl_pct).toBeGreaterThan(0);
    expect(summary.result.pnl_pct).toBeLessThan(20);
    expect(summary.result.max_underwater_hours).toBeGreaterThanOrEqual(0);
    expect(summary.result.worst_trade_pct).toBeGreaterThan(0);
    expect(summary.result.top_trade_share_pct).toBe(100);
    // One closed trade is below the 2-trade baseline floor, so MCP hides it.
    expect(summary.baseline).toBeNull();
    expect(summary.splits).not.toBeNull();
    expect(summary.splits?.windows).toHaveLength(3);
    expect(summary.splits?.boundary).toContain("starts flat");
    expect(summary.fills.map((f) => [f.side, f.tag])).toEqual([
      ["buy", "early-buy"],
      ["sell", "time-exit"],
    ]);
    expect(summary.attribution).toBe("Market data by CoinGecko API. Every derived number is a GeckoStrategy computation.");
    const link = new URL(summary.link);
    expect(link.origin).toBe("https://gecko.test");
    expect(link.pathname).toBe("/");
    expect(readLabUrl(link.search)).toEqual({ runId: summary.run_id, sentence: "Buys at the third bar and sells nine hours later." });

    const stored = Summary.parse((await call("get_run", { run_id: summary.run_id })).structuredContent);
    expect(stored.result).toEqual(summary.result);
  });

  test("run_program qualifies baseline under 5 closed trades and reports unqualified at 5+", async () => {
    const { call } = await connect();
    const threeTrades = `export default function onBar(t) {
  const i = t.bars.length;
  if (t.position === null && (i === 1 || i === 5 || i === 9)) t.buy({ tag: "b" });
  if (t.position !== null && (i === 3 || i === 7 || i === 11)) t.sell({ tag: "s" });
}`;
    const fiveTrades = `export default function onBar(t) {
  const i = t.bars.length;
  if (t.position === null && (i === 1 || i === 4 || i === 7 || i === 10 || i === 13)) t.buy({ tag: "b" });
  if (t.position !== null && (i === 2 || i === 5 || i === 8 || i === 11 || i === 14)) t.sell({ tag: "s" });
}`;
    const small = Summary.parse((await call("run_program", program(threeTrades))).structuredContent);
    expect(small.result.trades).toBe(3);
    expect(small.baseline).not.toBeNull();
    expect(small.baseline?.summary).toContain("too small to mean much");

    const enough = Summary.parse((await call("run_program", program(fiveTrades))).structuredContent);
    expect(enough.result.trades).toBe(5);
    expect(enough.baseline).not.toBeNull();
    expect(enough.baseline?.summary).not.toContain("too small to mean much");
  });

  test("a program that throws comes back as a tool error naming the bar and the error", async () => {
    const { call } = await connect();
    const result = await call("run_program", program(THROWER));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`(t.now ${HOUR0 + 2 * 3_600})`);
    expect(textOf(result)).toContain("no such indicator");
  });

  test("an identical program run returns the stored result without a credit or a call", async () => {
    const { call, calls } = await connect();
    const first = Summary.parse((await call("run_program", program(TRADER))).structuredContent);
    expect(first.credits_spent).toBeGreaterThan(0);
    const before = calls.length;
    const again = Summary.parse((await call("run_program", program(TRADER))).structuredContent);
    expect(again.credits_spent).toBe(0);
    expect(again.run_id).toBe(first.run_id);
    expect(calls.length).toBe(before);
  });

  test("a program is shown as from the trader's AI agent when it came in through the connector, and the page's run of it is another run, shown as a custom one", async () => {
    const { app, call } = await connect();
    const linked = await fromAgent(app, call);
    expect(labelOf(linked)).toBe("From your AI agent");

    const ran = await fromPage(app);
    expect(ran.id).not.toBe(linked.id);
    expect(labelOf(ran)).toBe("Custom program");
    // The same work from either path, so the same random entries.
    expect(ran.baseline).toEqual(linked.baseline);
    // The page's run left the connector's as it was.
    expect(labelOf(await read(app, linked.id))).toBe("From your AI agent");
  });

  test("a program that comes in through the connector after the page ran it is another run, shown as from the trader's AI agent, and the page's stays a custom one", async () => {
    const { app, call } = await connect();
    const ran = await fromPage(app);
    expect(labelOf(ran)).toBe("Custom program");

    const linked = await fromAgent(app, call);
    expect(linked.id).not.toBe(ran.id);
    expect(labelOf(linked)).toBe("From your AI agent");
    expect(labelOf(await read(app, ran.id))).toBe("Custom program");
  });

  test("test_cohort reports the plan on the cohort of a stored run, and refuses a run it does not hold", async () => {
    const { call } = await connect();
    const run = Summary.parse((await call("run_program", program(TRADER))).structuredContent);
    const report = Cohort.parse((await call("test_cohort", { run_id: run.run_id })).structuredContent);
    // The listings are empty here, so the cohort is the trader's own token alone.
    expect(report.summary.tested).toBe(1);
    expect(report.rows).toEqual([{ symbol: "TEST", status: "tested" }]);
    expect(report.limits).toContain("CoinGecko has no list of pools");
    const missing = await call("test_cohort", { run_id: "nope" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe("No stored run nope.");
  });

  test("compare_runs returns plain-word deltas for two runs on the same pool and period", async () => {
    const { call } = await connect();
    const slowExit = `export default function onBar(t) {
  if (t.position === null && t.positions === 0 && t.bars.length >= 3) t.buy({ tag: "b1" });
  if (t.position !== null && t.bars.length >= 12) t.sell({ tag: "s1" });
}`;
    const flatExit = `export default function onBar(t) {
  if (t.position === null && t.positions === 0 && t.bars.length >= 3) t.buy({ tag: "b1" });
  if (t.position !== null && t.bars.length >= 6) t.sell({ tag: "s1" });
}`;
    const base = Summary.parse((await call("run_program", program(flatExit))).structuredContent);
    const cand = Summary.parse((await call("run_program", program(slowExit))).structuredContent);

    const compared = await call("compare_runs", { baseline_run_id: base.run_id, candidate_run_id: cand.run_id });
    expect(compared.isError).toBeFalsy();
    const body = textOf(compared);
    expect(body).toContain("Net return moved");
    expect(body).toContain("better");
    expect(body).toContain("Worst drawdown");
    expect(body).toContain("Trades stayed at 1");
    expect(body).toContain("Fees and impact");

    const CompareSchema = z.object({
      baseline_run_id: z.string(),
      candidate_run_id: z.string(),
      credits_spent: z.number(),
      deltas: z.object({
        net_return_pct: z.object({ delta_pts: z.number(), verdict: z.enum(["better", "worse", "unchanged"]) }),
        max_drawdown_pct: z.object({ delta_depth_pts: z.number(), verdict: z.enum(["better", "worse", "unchanged"]) }),
        trades: z.object({ delta: z.number(), verdict: z.literal("neutral") }),
        fees_and_impact_usd: z.object({ delta_usd: z.number(), verdict: z.enum(["better", "worse", "unchanged"]) }),
      }),
    });
    const parsed = CompareSchema.parse(compared.structuredContent);
    expect(parsed.credits_spent).toBe(0);
    expect(parsed.deltas.net_return_pct.delta_pts).toBeGreaterThan(10);
    expect(parsed.deltas.net_return_pct.verdict).toBe("better");
    expect(parsed.deltas.trades.delta).toBe(0);
  });

  test("compare_runs refuses unknown runs and runs on different pools or periods", async () => {
    const { call } = await connect();
    const base = Summary.parse((await call("run_program", program(TRADER))).structuredContent);
    const otherPoolRun = Summary.parse((await call("run_program", { ...program(TRADER), pool: OTHER_POOL })).structuredContent);
    const otherPeriodRun = Summary.parse(
      (await call("run_program", { ...program(TRADER), period: { type: "last_days", days: 2 } })).structuredContent,
    );

    const missing = await call("compare_runs", { baseline_run_id: "nope", candidate_run_id: base.run_id });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe("No stored run nope.");

    const diffPool = await call("compare_runs", { baseline_run_id: base.run_id, candidate_run_id: otherPoolRun.run_id });
    expect(diffPool.isError).toBe(true);
    expect(textOf(diffPool)).toContain("Pools differ");

    const diffPeriod = await call("compare_runs", { baseline_run_id: base.run_id, candidate_run_id: otherPeriodRun.run_id });
    expect(diffPeriod.isError).toBe(true);
    expect(textOf(diffPeriod)).toContain("Periods differ");
  });
});
