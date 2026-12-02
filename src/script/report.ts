/**
 * Reruns the spike's evidence and prints it as markdown: sandbox cost, the ten prompts, parity on the demo bundle and
 * on synthetic minute and 15-second candles. `bun src/script/report.ts`. No network, no CoinGecko credit.
 */
import type { ZoomRequest } from "../engine/api";
import { complete, type Strategy } from "../core/strategy";
import { timeline } from "../engine";
import { parseStrategy } from "../parse";
import { PARITY, PROMPTS, scriptText, toolkitText } from "./cases";
import { compile, typecheck } from "./compile";
import { demoPriced } from "./demo";
import { compareRuns, fillsOf } from "./parity";
import { runScript, runStrategy, type Priced } from "./run";
import { loadQuickJS } from "./sandbox";
import { CASES, priced as syntheticPriced, synthetic } from "./synthetic";

const AS_OF = new Date(1796184000000);
const ms = (x: number): string => x.toFixed(1);
const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Number.NaN;

function js(source: string): string {
  const out = compile(source);
  if (!out.ok) throw new Error(out.errors.join("; "));
  return out.js;
}

function parsed(sentence: string): Strategy {
  const done = complete(parseStrategy(sentence, { now: AS_OF }).draft);
  if (!done.ok) throw new Error(`${sentence}: missing ${done.missing.join(", ")}`);
  return done.strategy;
}

// Sandbox cost.
let t0 = performance.now();
await loadQuickJS();
const loadMs = performance.now() - t0;
const toolkit = toolkitText();
t0 = performance.now();
typecheck(scriptText("./examples/wif-rule.ts"), toolkit);
const checkCold = performance.now() - t0;
const checks: number[] = [];
const transpiles: number[] = [];
for (const p of PROMPTS) {
  const source = scriptText(p.file);
  t0 = performance.now();
  const errors = typecheck(source, toolkit);
  checks.push(performance.now() - t0);
  if (errors.length > 0) throw new Error(`${p.file}: ${errors.join("; ")}`);
  t0 = performance.now();
  js(source);
  transpiles.push(performance.now() - t0);
}

const wif = await demoPriced("WIF", { type: "last_days", days: 90 });
const holdJs = js(scriptText("./examples/buy-hold.ts"));
const repeats: number[] = [];
for (let i = 0; i < 9; i++) repeats.push((await runScript(holdJs, { amount: 1000, currency: "USD" }, wif)).ms);
const engineRepeats: number[] = [];
const holdStrategy = parsed("Buy WIF at the start");
for (let i = 0; i < 9; i++) engineRepeats.push(runStrategy(holdStrategy, wif, timeline).ms);

console.log("## Sandbox cost\n");
console.log("| Step | Measured |\n|---|---|");
console.log(`| Load the QuickJS wasm module, once per process | ${ms(loadMs)} ms |`);
console.log(`| Type check a script against the toolkit, first call (parses the ES2022 lib) | ${ms(checkCold)} ms |`);
console.log(`| Type check a script, warm, median of 10 | ${ms(median(checks))} ms |`);
console.log(`| Strip types, median of 10 | ${ms(median(transpiles))} ms |`);
console.log(`| Buy and hold on WIF, ${wif.hours} hourly bars: sandbox, walk and ledger, median of 9 | ${ms(median(repeats))} ms |`);
console.log(`| Same, per bar | ${((median(repeats) / wif.hours) * 1000).toFixed(1)} µs |`);
console.log(`| JSON engine on the same bars, "Buy WIF at the start", median of 9 | ${ms(median(engineRepeats))} ms |`);

console.log(`\n## Ten prompts on WIF, last 90 days (${wif.hours} hourly bars, hour timing)\n`);
console.log("| Prompt | Buys | Sells | Positions | P&L | P&L % | Hold % | Fees | Impact | Passes | ms |\n|---|---|---|---|---|---|---|---|---|---|---|");
for (const p of PROMPTS) {
  const run = await runScript(js(scriptText(p.file)), p.size, wif);
  const m = run.books.metrics;
  const buys = run.intents.filter((x) => x.side === "buy").length;
  console.log(
    `| ${p.prompt} | ${buys} | ${run.intents.length - buys} | ${m.trades} | $${m.pnlUsd.toFixed(2)} | ${m.pnlPct.toFixed(2)}% | ${m.holdPct.toFixed(2)}% | $${m.feesUsd.toFixed(2)} | $${m.impactUsd.toFixed(2)} | ${run.passes} | ${ms(run.ms)} |`,
  );
}

console.log("\n## Parity with the JSON engine on the demo bundle, fill for fill\n");
console.log("| Sentence | Engine fills | Script fills | Differences | Engine P&L | Script P&L |\n|---|---|---|---|---|---|");
for (const c of PARITY) {
  const strategy = parsed(c.sentence);
  const priced = await demoPriced(strategy.token, strategy.period);
  const engine = runStrategy(strategy, priced, timeline);
  const script = await runScript(js(scriptText(c.file)), strategy.size, priced);
  const diffs = compareRuns(engine, script);
  const labels = diffs.filter((d) => d.field === "reason" && d.engine === "schedule").length;
  const other = diffs.length - labels;
  const text = diffs.length === 0 ? "none" : `${labels > 0 ? `reason "schedule" vs "entry" on ${labels} buys` : ""}${other > 0 ? ` ${other} other` : ""}`;
  console.log(`| ${c.sentence} | ${fillsOf(engine).length} | ${fillsOf(script).length} | ${text} | $${engine.books.metrics.pnlUsd.toFixed(2)} | $${script.books.metrics.pnlUsd.toFixed(2)} |`);
}

console.log("\n## Parity on synthetic minute and 15-second candles, 12 seeds per rule\n");
console.log("| Rule | Engine fills | Runs identical | Where the others first differ |\n|---|---|---|---|");
for (const c of CASES) {
  const source = js(c.script);
  let same = 0;
  let fills = 0;
  const differ: string[] = [];
  for (let seed = 1; seed <= 12; seed++) {
    const d = synthetic(seed, 24 * 20, new Set([100, 101, 300]));
    const zoomFor = (r: ZoomRequest) => (r.timing === "minute" ? d.minute : d.second).get(r.hour) ?? [];
    const p: Priced = { ...syntheticPriced, base: { ...syntheticPriced.base, hourly: d.hourly }, zoomFor };
    const engine = runStrategy(c.strategy, p, timeline);
    const script = await runScript(source, c.strategy.size, p);
    fills += fillsOf(engine).length;
    const diffs = compareRuns(engine, script).filter((x) => !(x.field === "reason" && x.engine === "schedule"));
    const first = diffs[0];
    if (first === undefined) {
      same++;
      continue;
    }
    // The fill where the paths part, and what each path does next.
    const at = fillsOf(engine)[first.fill];
    const fields = diffs.filter((x) => x.fill === first.fill).map((x) => x.field);
    const next = fillsOf(script)[first.fill + 1];
    const sameHour = at !== undefined && next !== undefined && Math.floor(next.ts / 3_600_000) === Math.floor(at.ts / 3_600_000);
    differ.push(`seed ${seed}: ${at?.reason ?? "?"}${at?.gap ? " gapped" : ""} ${at !== undefined && at.ts % 3_600_000 === 0 ? "at the open" : "inside the hour"}, only ${fields.join(", ")} differs; script's next ${next?.side ?? "none"} ${sameHour ? "in the same hour" : "later"}`);
  }
  console.log(`| ${c.name} | ${fills} | ${same} of 12 | ${differ.join("<br>") || "none"} |`);
}
