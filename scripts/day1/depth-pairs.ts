// Zero-credit follow-up: depth measured from pairs of consecutive same-side trades against the composition walk.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { allTrades, type Trade } from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, quantile, save } from "./lib";

const saved = z
  .object({
    cutoffs: z.record(z.string(), z.number()),
    partA: z.object({ pools: z.array(z.object({ pool: z.string(), baseBalance: z.number(), quoteBalance: z.number(), createdAt: z.string() })) }),
  })
  .parse(JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")));
const client = openStudyClient(0);
const execPrice = (t: Trade) => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);
interface R {
  base: number;
  quote: number;
}

const rows = [];
for (const p of saved.partA.pools) {
  const cutoff = saved.cutoffs[p.pool];
  if (cutoff === undefined) continue;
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
  // Pairs of consecutive same-side trades with nothing between them. The fee cancels in the price ratio.
  const quote: { depth: number; size: number; gapMs: number }[] = [];
  const base: { depth: number; size: number; gapMs: number }[] = [];
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1]!, b = items[i]!;
    if (a.kind !== b.kind || a.ts === b.ts) continue;
    const ratio = execPrice(b) / execPrice(a);
    if (a.kind === "buy" && ratio > 1) quote.push({ depth: b.fromAmount / (ratio - 1), size: b.fromAmount / before[i]!.quote, gapMs: b.ts - a.ts });
    if (a.kind === "sell" && ratio < 1) base.push({ depth: b.fromAmount / (1 - ratio), size: b.fromAmount / before[i]!.base, gapMs: b.ts - a.ts });
  }
  // Readable pairs: the moving trade is between 0.05% and 20% of the pool, within three seconds of the last.
  const readable = (pairs: { depth: number; size: number; gapMs: number }[], scale: number) => pairs.filter((r) => r.size > 0.0005 && r.size < 0.2 && r.gapMs < 3000).map((r) => r.depth * scale);
  const q = readable(quote, 1);
  const b = readable(base, p.quoteBalance / p.baseBalance);
  const summary = (v: number[]) => ({ p10: quantile(v, 0.1), median: quantile(v, 0.5), p90: quantile(v, 0.9), n: v.length });
  rows.push({ pool: p.pool, createdAt: p.createdAt, quoteBalance: p.quoteBalance, solDepthFromBuyPairsOverComposition: summary(q.map((v) => v / p.quoteBalance)), baseDepthFromSellPairsOverCompositionInSol: summary(b.map((v) => v / p.quoteBalance)) });
}

save("depth-pairs", { rows });
for (const r of rows) console.log(`${r.pool.slice(0, 6)}… SOL depth pairs ${JSON.stringify(r.solDepthFromBuyPairsOverComposition)} base depth pairs ${JSON.stringify(r.baseDepthFromSellPairsOverCompositionInSol)}`);
client.close();
