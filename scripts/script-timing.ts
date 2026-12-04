/**
 * Usage: bun scripts/script-timing.ts
 *
 * What the shipped programs need from the script runners, and what a runaway takes to hit the limits. It reads candles
 * already on disk and never calls CoinGecko: the demo bundle's hourly candles for the editor starters and the Sage
 * programs, and the minute candles in data/coingecko.sqlite when that cache holds a run's worth. A zoomed pass needs
 * an hour's finer candles, which the cache rarely has, so each asked hour is walked from its open to its close to make
 * them. That changes how many hours a run zooms, not what a pass costs, which is one call per bar.
 *
 * Times are wall time on this machine, one pass at a time on one real runner process. A production machine is slower.
 */
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { z } from "zod";
import type { Candle } from "../src/core/result";
import { MINUTE_MAX_DAYS, type Period } from "../src/core/strategy";
import type { Market, Timeline, Zoom } from "../src/engine/api";
import { historyStart, MINUTE_HISTORY, RUN_MS } from "../src/script/adapter";
import { ScriptError } from "../src/script/error";
import { EXAMPLE_SCRIPTS } from "../src/script/examples";
import { SAGE_IDEAS } from "../src/script/sage";
import { PASS_MS } from "../src/script/sandbox";
import { createScriptPool, PASS_GRACE_MS, scriptBudget, type ScriptPool } from "../src/server/script-pool";

const BUNDLE = new URL("../web/src/data/demo/data/", import.meta.url);
const CACHE = new URL("../data/coingecko.sqlite", import.meta.url);
const DAY = 86_400;
const HOUR = 3_600;
const MINUTE = 60;
const SPEND = { kind: "usd", amount: 1000 } as const;
const EMPTY = "export default function onBar(t) {}";
const CandlesSchema = z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]));
const CandleFileSchema = z.object({ t0: z.number(), scale: z.number(), candles: CandlesSchema });
const TokensFileSchema = z.array(z.object({ id: z.string(), info: z.object({ supply: z.object({ total: z.number() }) }) }));
const PageSchema = z.object({ data: z.object({ attributes: z.object({ ohlcv_list: CandlesSchema }) }) });

interface Program {
  readonly name: string;
  readonly source: string;
  readonly token: string;
  readonly period: Period;
  readonly template: boolean;
}

const PROGRAMS: readonly Program[] = [
  { name: "empty onBar", source: EMPTY, token: "WIF", period: { type: "last_days", days: 90 }, template: false },
  ...EXAMPLE_SCRIPTS.map((e): Program => ({ name: `starter ${e.name}`, source: e.script.source, token: e.script.token, period: e.script.period, template: e.script.template !== undefined })),
  ...SAGE_IDEAS.map((e): Program => ({ name: `sage ${e.label}`, source: e.script.source, token: e.script.token, period: e.script.period, template: e.script.template !== undefined })),
];

/** The demo bundle's candles for a token, which is also the key its file is named by. */
async function bundleCandles(id: string): Promise<Candle[]> {
  const file = CandleFileSchema.parse(await Bun.file(new URL(`${id}.json`, BUNDLE)).json());
  return file.candles.map(([h, o, hi, lo, cl, v]): Candle => [file.t0 + h * HOUR, o * file.scale, hi * file.scale, lo * file.scale, cl * file.scale, v]);
}

/** Every 1000-candle page of one timeframe the cache holds for the pool with the most of them, oldest first. Null without them. */
function cachedCandles(timeframe: "hour" | "minute"): { pool: string; candles: Candle[] } | null {
  if (!existsSync(CACHE.pathname)) return null;
  const db = new Database(CACHE.pathname, { readonly: true });
  try {
    const tail = `/ohlcv/${timeframe}?before_timestamp=%&currency=usd&limit=1000`;
    const most = db.query("select substr(url, 1, instr(url, '/ohlcv/') - 1) as base, count(*) as n from pages where url like ? and status = 200 group by 1 order by 2 desc limit 1").get(`%${tail}`) as { base: string; n: number } | null;
    if (most === null) return null;
    const pages = db.query("select body from pages where url like ? and status = 200").all(`${most.base}${tail}`) as { body: string }[];
    const byTs = new Map<number, Candle>();
    for (const page of pages) for (const c of PageSchema.parse(JSON.parse(page.body)).data.attributes.ohlcv_list) byTs.set(c[0], c);
    return { pool: most.base.slice(most.base.lastIndexOf("/") + 1), candles: [...byTs.values()].sort((a, b) => a[0] - b[0]) };
  } finally {
    db.close();
  }
}

/**
 * An hour's candles at `steps` even intervals, walked from its open through its low and high, in an order the hour
 * picks, to its close, with its volume spread evenly.
 */
function walk(hour: number, h: Candle, steps: number): Candle[] {
  const [, o, hi, lo, cl, v] = h;
  const path = (hour / HOUR) % 2 === 0 ? [o, hi, lo, cl] : [o, lo, hi, cl];
  return Array.from({ length: steps }, (_, i): Candle => {
    const x = (i / steps) * 3;
    const seg = Math.min(2, Math.floor(x));
    const p = path[seg]! + (path[seg + 1]! - path[seg]!) * (x - seg);
    return [hour + Math.floor((i * HOUR) / steps), p, p * 1.002, p * 0.998, p, v / steps];
  });
}

interface Outcome {
  /** Wall time of each pass, from posting it to its answer. */
  readonly ms: readonly number[];
  readonly zoomed: number;
  /** Null when the run answered done. */
  readonly error: string | null;
}

/** Runs `decide` until it answers done or fails, walking each hour's finer candles as the run asks for them. */
async function settle(decide: (market: Market) => Promise<Timeline>, base: Omit<Market, "zoom">): Promise<Outcome> {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...base, zoom };
  const ms: number[] = [];
  const fail = (error: unknown): Outcome => ({ ms, zoomed: zoom.size, error: error instanceof ScriptError ? `${error.kind}: ${error.detail}` : String(error) });
  for (;;) {
    const t0 = performance.now();
    let answer: Timeline;
    try {
      answer = await decide(market);
    } catch (error) {
      ms.push(performance.now() - t0);
      return fail(error);
    }
    ms.push(performance.now() - t0);
    if (answer.kind === "done") return { ms, zoomed: zoom.size, error: null };
    for (const r of answer.requests) {
      const had = zoom.get(r.hour);
      if (had !== undefined && (r.timing === "minute" ? had.minute !== null : had.second !== null)) continue;
      const h = base.hourly.findLast((c) => c[0] <= r.hour) ?? base.hourly[0]!;
      zoom.set(r.hour, r.timing === "minute" ? { minute: walk(r.hour, h, 60), second: null } : { minute: had?.minute ?? [], second: walk(r.hour, h, 240) });
    }
  }
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/** Prints aligned columns: text left, numbers right. The first row is the header. */
function table(rows: readonly (readonly (string | number)[])[]): void {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  for (const r of rows) {
    console.log(
      r
        .map((c, i) => {
          const text = String(c);
          return typeof c === "number" ? text.padStart(widths[i]!) : text.padEnd(widths[i]!);
        })
        .join("  "),
    );
  }
}

const section = (text: string): void => console.log(`\n== ${text}`);

async function main(): Promise<void> {
  const tokens = TokensFileSchema.parse(await Bun.file(new URL("tokens.json", BUNDLE)).json());
  const supply = new Map(tokens.map((t) => [t.id, t.info.supply.total]));
  const bundle = new Map<string, Candle[]>();
  const hourlyOf = async (id: string): Promise<Candle[]> => {
    let candles = bundle.get(id);
    if (candles === undefined) bundle.set(id, (candles = await bundleCandles(id)));
    return candles;
  };
  const lastHour = (await hourlyOf("wif")).at(-1)![0] + HOUR;
  const pool = createScriptPool(1);
  /** `token`'s market over the last `days` days of the bundle, with the 30 days of history a program reads first. */
  const marketOf = async (token: string, days: number): Promise<Omit<Market, "zoom">> => {
    const from = lastHour - days * DAY;
    const all = await hourlyOf(token.toLowerCase());
    return { from, to: lastHour, hourly: all.filter((c) => c[0] >= historyStart(from) && c[0] < lastHour), supply: { tokens: supply.get(token.toLowerCase()) ?? 0, kind: "total" } };
  };
  /** A program's market, with minute candles for its bars when it runs on minute bars. */
  type Scene = { readonly base: Omit<Market, "zoom">; readonly minutes: readonly Candle[] | null };
  /** The bundle's last `days` days of a program's token, on hourly bars, or on minute candles walked from them. */
  const bundleScene = (daysOf: (p: Program) => number, walked = false) => async (p: Program): Promise<Scene> => {
    const base = await marketOf(p.token, daysOf(p));
    return { base, minutes: walked ? base.hourly.filter((c) => c[0] >= base.from - MINUTE_HISTORY * MINUTE).flatMap((c) => walk(c[0], c, 60)) : null };
  };
  /** Runs every program on the scene `of` gives it and prints a row each. */
  const runPrograms = async (title: string, of: (p: Program) => Promise<Scene>): Promise<void> => {
    section(title);
    const rows: (string | number)[][] = [["program", "token", "days", "bars", "passes", "slowest ms", "total ms", "zoomed", "outcome"]];
    for (const p of PROGRAMS) {
      const { base, minutes } = await of(p);
      const bars = (minutes ?? base.hourly).filter((c) => c[0] >= base.from).length;
      const r = await settle(pool.timelineFn(p.source, { minutes, spend: SPEND, template: p.template }), base);
      rows.push([p.name, p.token, Math.round((base.to - base.from) / DAY), bars, r.ms.length, Math.round(Math.max(...r.ms)), Math.round(sum(r.ms)), r.zoomed, r.error ?? "done"]);
    }
    table(rows);
  };

  try {
    section("One runner's fixed costs: an empty program over 90 days of WIF");
    const wif = await marketOf("WIF", 90);
    const bars = wif.hourly.filter((c) => c[0] >= wif.from).length;
    const cold = await settle(pool.timelineFn(EMPTY, { minutes: null, spend: SPEND }), wif);
    const warm = await settle(pool.timelineFn(EMPTY, { minutes: null, spend: SPEND }), wif);
    console.log(`first pass on a new runner: ${Math.round(cold.ms[0]!)} ms. Same pass again: ${Math.round(warm.ms[0]!)} ms for ${bars} bars, about ${Math.round((warm.ms[0]! / bars) * 1000)} us a bar.`);

    await runPrograms("Shipped programs on hourly bars, each on its own period", bundleScene((p) => (p.period.type === "last_days" ? p.period.days : 180)));
    await runPrograms("Shipped programs on hourly bars over 180 days, the bundle's whole history", bundleScene(() => 180));

    const minutes = cachedCandles("minute");
    if (minutes === null || minutes.candles.length < 2 * DAY / MINUTE) {
      section("Shipped programs on real minute candles: skipped. The cache holds fewer than two days for any pool.");
    } else {
      const byHour = new Map<number, Candle>();
      for (const m of minutes.candles) {
        const h = m[0] - (m[0] % HOUR);
        const had = byHour.get(h);
        byHour.set(h, had === undefined ? [h, m[1], m[2], m[3], m[4], m[5]] : [h, had[1], Math.max(had[2], m[2]), Math.min(had[3], m[3]), m[4], had[5] + m[5]]);
      }
      const first = Math.floor(minutes.candles[0]![0] / DAY) * DAY + DAY;
      const last = Math.floor(minutes.candles.at(-1)![0] / DAY) * DAY;
      section(`Shipped programs on ${Math.round((last - first) / DAY)} days of real minute candles from pool ${minutes.pool.slice(0, 8)}, their hours built from them`);
      await runPrograms("real minute candles", async (): Promise<Scene> => ({
        base: { from: first, to: last, hourly: [...byHour.values()].filter((c) => c[0] < last), supply: null },
        minutes: minutes.candles.filter((c) => c[0] >= first - MINUTE_HISTORY * MINUTE && c[0] < last),
      }));
    }
    await runPrograms(`Shipped programs on ${MINUTE_MAX_DAYS} days of minute bars, the most a minute program may cover, on minute candles walked from the bundle's hours`, bundleScene(() => MINUTE_MAX_DAYS, true));

    section(`A slow program that passes every pass: how long one run holds a runner, with a run limit of ${RUN_MS / 1000} s`);
    const busy = (turns: number) => `export default function onBar(t) {\n  let s = 0;\n  for (let i = 0; i < ${turns}; i++) s += i % 7;\n  if (t.position === null) t.buy();\n  t.sellLimit({ fromEntry: 1 });\n  t.sellStop({ fromEntry: -1 });\n}`;
    // About half a second of arithmetic for each bar the walk has reached so far, so a pass passes and the rounds add up.
    const turns = 600_000;
    const slow = await settle(pool.timelineFn(busy(turns), { minutes: null, spend: SPEND }), wif);
    console.log(`${turns} turns of arithmetic a bar. Passes: ${slow.ms.map((m) => Math.round(m)).join(", ")} ms. Total ${Math.round(sum(slow.ms))} ms over ${slow.ms.length} passes. ${slow.error ?? "done"}`);

    section(`Runaways: time to the failure, then the next pass on the same pool. Pass limit ${PASS_MS / 1000} s, pool deadline ${PASS_MS + PASS_GRACE_MS} ms`);
    const nextPass = async (): Promise<number> => {
      const t0 = performance.now();
      return (await settle(pool.timelineFn(EMPTY, { minutes: null, spend: SPEND }), wif)).error === null ? performance.now() - t0 : -1;
    };
    const fill = `const keep = [];\nfor (let i = 0; i < 350000; i++) keep.push({ a: i, b: [i], c: "s" + (i % 97) });\nconst a = [];\n`;
    const million = "const a = Array.from({ length: 1000000 }, (_, i) => i);";
    const typed = (n: number) => `const a = new Float64Array(${n}); for (let i = 0; i < a.length; i++) a[i] = (i * 7919) % 100003;`;
    const typedLoop = (n: number) => `export default function onBar(t) { ${typed(n)} for (;;) a.sort(); }`;
    const runaways: [string, string][] = [
      ["infinite loop in onBar", "let x = 0;\nexport default function onBar(t) { while (true) x++; }"],
      ["infinite loop at the module top level", "let x = 0;\nwhile (true) x++;\nexport default function onBar(t) {}"],
      ["loop catching the interpreter's interrupt", "export default function onBar(t) { for (;;) { try { for (;;) {} } catch (e) {} } }"],
      ["arithmetic loop", "export default function onBar(t) { let s = 0; for (let i = 0; i < 1e12; i++) s += Math.sqrt(i % 1000); }"],
      ["infinite recursion", "function f() { return f(); }\nexport default function onBar(t) { f(); }"],
      ["string doubling until too long", "let s = 'x';\nexport default function onBar(t) { while (true) s += s; }"],
      ["arrays until out of memory", "const a = [];\nexport default function onBar(t) { while (true) a.push(new Array(10000).fill(1)); }"],
      ["small objects until out of memory", "const a = [];\nexport default function onBar(t) { while (true) a.push({ x: 1, y: [1, 2, 3], z: 's' }); }"],
      ["failed allocations in a loop on a full heap", `${fill}export default function onBar(t) { while (true) { try { a.push(new Array(100000).fill(1)); } catch (e) {} } }`],
      ["catastrophic regexp backtracking", "export default function onBar(t) { for (;;) /(a+)+b/.test('a'.repeat(40)); }"],
      ["sorting 400k numbers in a loop", "export default function onBar(t) { for (;;) { const a = Array.from({ length: 400000 }, (_, i) => (i * 7919) % 100003); a.sort(); } }"],
      ["stringifying a million numbers in a loop", `export default function onBar(t) { ${million} for (;;) JSON.stringify(a); }`],
      ["parsing 7 MB of JSON in a loop", `export default function onBar(t) { ${million} const s = JSON.stringify(a); for (;;) JSON.parse(s); }`],
      ["sorting a 2M typed array in a loop", typedLoop(2_000_000)],
    ];
    const rows: (string | number)[][] = [["runaway", "to fail ms", "next pass ms", "stopped by"]];
    for (const [name, source] of runaways) {
      const t0 = performance.now();
      const r = await settle(pool.timelineFn(source, { minutes: null, spend: SPEND }), wif);
      const after = await nextPass();
      rows.push([name, Math.round(performance.now() - t0), Math.round(after), r.error ?? "PASSED"]);
    }
    table(rows);

    section("One native call in a pass that does nothing else, to show what one turn of those loops costs");
    const once = (body: string) => `export default function onBar(t) {\n  if (t.positions > 0) return;\n  t.buy();\n  ${body}\n}`;
    const singles: [string, string][] = [
      ["sorting a 200k typed array", once(`${typed(200_000)} a.sort();`)],
      ["sorting a 2M typed array", once(`${typed(2_000_000)} a.sort();`)],
      ["stringifying a million numbers", once(`${million} JSON.stringify(a);`)],
      ["parsing 7 MB of JSON", once(`${million} JSON.parse(JSON.stringify(a));`)],
    ];
    const single: (string | number)[][] = [["one pass", "ms", "outcome"]];
    for (const [name, source] of singles) {
      const t0 = performance.now();
      const r = await settle(pool.timelineFn(source, { minutes: null, spend: SPEND }), wif);
      single.push([name, Math.round(performance.now() - t0), r.error ?? "ok"]);
    }
    table(single);
  } finally {
    pool.close();
  }
}

await main();
