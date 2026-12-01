// Zero-credit follow-up on the reserve rebuild. Reads cached pages only: the client has a budget of zero.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { allTrades, poolComposition, type Trade } from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, quantile } from "./lib";

const BPS = 10_000;
const FEE = 0.0025;

const saved = z
  .object({
    cutoffs: z.record(z.string(), z.number()),
    partA: z.object({ pools: z.array(z.object({ pool: z.string() })) }),
  })
  .parse(JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")));

const client = openStudyClient(0);

/** Execution price in SOL per token, fee included. */
function execPrice(t: Trade): number {
  return t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount;
}

interface Reserves {
  base: number;
  quote: number;
}

/** Walks backward from the composition with actual amounts. Returns reserves before each trade, oldest first. */
function walk(comp: Reserves, trades: readonly Trade[]) {
  const before: Reserves[] = new Array(trades.length);
  let after = comp;
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i]!;
    const b =
      t.kind === "buy"
        ? { base: after.base + t.toAmount, quote: after.quote - t.fromAmount }
        : { base: after.base - t.fromAmount, quote: after.quote + t.toAmount };
    before[i] = b;
    after = b;
  }
  return before;
}

function out(t: Trade, r: Reserves, f: number): number {
  const net = t.fromAmount * (1 - f);
  return t.kind === "buy" ? (r.base * net) / (r.quote + net) : (r.quote * net) / (r.base + net);
}

for (const { pool } of saved.partA.pools) {
  const cutoff = saved.cutoffs[pool];
  if (cutoff === undefined) continue;
  const comp = await poolComposition(client, { pool: pool as never });
  if (comp.kind === "error") continue;
  const trades = await allTrades(client, { pool: pool as never, from: cutoff - HOUR, to: cutoff, maxPages: 5 });
  if (trades.kind === "error") continue;
  const items = trades.data.items.filter((t) => t.ts <= cutoff);
  const before = walk({ base: comp.data.baseBalance, quote: comp.data.quoteBalance }, items);

  // 1. Implied fee per side under the plain composition reserves.
  const fee = (t: Trade, r: Reserves) =>
    t.kind === "buy"
      ? 1 - (t.toAmount * r.quote) / (t.fromAmount * (r.base - t.toAmount))
      : 1 - (t.toAmount * r.base) / (t.fromAmount * (r.quote - t.toAmount));
  const buyFees = items.map((t, i) => (t.kind === "buy" ? fee(t, before[i]!) * BPS : NaN)).filter((v) => !Number.isNaN(v));
  const sellFees = items.map((t, i) => (t.kind === "sell" ? fee(t, before[i]!) * BPS : NaN)).filter((v) => !Number.isNaN(v));

  // 2. Pin the ratio to each trade's own exec price, keep the scale from the walk, predict the output.
  const anchored = items.map((t, i) => {
    const r = before[i]!;
    const scale = Math.sqrt(r.base * r.quote);
    const mid = execPrice(t) / (1 + FEE * (t.kind === "buy" ? 1 : -1));
    const pinned = { base: scale / Math.sqrt(mid), quote: scale * Math.sqrt(mid) };
    return { size: (t.kind === "buy" ? t.fromAmount : t.fromAmount * mid) / pinned.quote, err: Math.abs(out(t, pinned, FEE) / t.toAmount - 1) * BPS };
  });
  const big = anchored.filter((a) => a.size > 0.001).map((a) => a.err);
  const all = anchored.map((a) => a.err);

  // 3. Plain composition reserves at the pool's 25 bps fee, for comparison.
  const plain = items.map((t, i) => Math.abs(out(t, before[i]!, FEE) / t.toAmount - 1) * BPS);

  console.log(`\n${pool.slice(0, 6)}… quote ${comp.data.quoteBalance.toFixed(2)} SOL, ${items.length} trades`);
  console.log(`  implied fee under composition reserves: buys p10/med/p90 ${quantile(buyFees, 0.1)?.toFixed(0)}/${quantile(buyFees, 0.5)?.toFixed(0)}/${quantile(buyFees, 0.9)?.toFixed(0)} bps (n=${buyFees.length}); sells ${quantile(sellFees, 0.1)?.toFixed(0)}/${quantile(sellFees, 0.5)?.toFixed(0)}/${quantile(sellFees, 0.9)?.toFixed(0)} bps (n=${sellFees.length})`);
  console.log(`  output error with composition reserves at 25 bps: median ${quantile(plain, 0.5)?.toFixed(1)} p95 ${quantile(plain, 0.95)?.toFixed(1)} bps`);
  console.log(`  output error with ratio pinned, scale from walk: median ${quantile(all, 0.5)?.toFixed(2)} p95 ${quantile(all, 0.95)?.toFixed(2)} bps; trades over 0.1% of pool: n=${big.length} median ${quantile(big, 0.5)?.toFixed(2)} p95 ${quantile(big, 0.95)?.toFixed(2)} bps`);
}
client.close();
