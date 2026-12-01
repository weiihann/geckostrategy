// Zero-credit follow-up: measure depth from consecutive same-side trade pairs and compare with the composition walk.
import { readFileSync } from "node:fs";
import { allTrades, type Trade } from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, quantile } from "./lib";

const saved = JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8"));
const cutoffs: Record<string, number> = saved.cutoffs;
const pools: { pool: string; baseBalance: number; quoteBalance: number; createdAt: string }[] = saved.partA.pools;
const client = openStudyClient(0);
const execPrice = (t: Trade) => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);
interface R { base: number; quote: number }

for (const p of pools) {
  const cutoff = cutoffs[p.pool]!;
  const trades = await allTrades(client, { pool: p.pool as never, from: cutoff - HOUR, to: cutoff, maxPages: 5 });
  if (trades.kind === "error") continue;
  const items = trades.data.items.filter((t) => t.ts <= cutoff);
  const before: R[] = new Array(items.length);
  let after: R = { base: p.baseBalance, quote: p.quoteBalance };
  for (let i = items.length - 1; i >= 0; i--) {
    const t = items[i]!;
    const b = t.kind === "buy" ? { base: after.base + t.toAmount, quote: after.quote - t.fromAmount } : { base: after.base - t.fromAmount, quote: after.quote + t.toAmount };
    before[i] = b;
    after = b;
  }
  // Depth in the quote (SOL) side from a pair of consecutive same-side trades with no trade between them.
  const quoteDepth: { ratio: number; size: number; gapMs: number }[] = [];
  const baseDepth: { ratio: number; size: number; gapMs: number }[] = [];
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1]!, b = items[i]!;
    if (a.kind !== b.kind || a.ts === b.ts) continue;
    const ratio = execPrice(b) / execPrice(a);
    if (a.kind === "buy") {
      const u = ratio - 1; // buy pushes price up: exec_b/exec_a = 1 + u_b
      if (u > 0) quoteDepth.push({ ratio: b.fromAmount / u / before[i]!.quote, size: b.fromAmount / before[i]!.quote, gapMs: b.ts - a.ts });
    } else {
      const u = 1 - ratio; // sell pushes price down: exec_b/exec_a = 1 - u_b
      if (u > 0) baseDepth.push({ ratio: b.fromAmount / u / before[i]!.base, size: b.fromAmount / before[i]!.base, gapMs: b.ts - a.ts });
    }
  }
  const fmt = (rows: { ratio: number; size: number; gapMs: number }[]) => {
    const good = rows.filter((r) => r.size > 0.0005 && r.size < 0.2 && r.gapMs < 3000).map((r) => r.ratio);
    return `n=${good.length} measured/walk: p10 ${quantile(good, 0.1)?.toFixed(2)} median ${quantile(good, 0.5)?.toFixed(2)} p90 ${quantile(good, 0.9)?.toFixed(2)}`;
  };
  console.log(`${p.pool.slice(0, 6)}… created ${p.createdAt}  quote ${p.quoteBalance.toFixed(2)} SOL base ${p.baseBalance.toExponential(3)}`);
  console.log(`   SOL depth from buy pairs:  ${fmt(quoteDepth)}`);
  console.log(`   base depth from sell pairs: ${fmt(baseDepth)}`);
}
client.close();
