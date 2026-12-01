// Zero-credit follow-up on the reserve rebuild. Reads cached pages only: the client has a budget of zero.
// Splits the implied fee by side under the composition reserves, and prices each trade with its ratio pinned.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { allTrades, poolComposition, type Trade } from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, quantile, save } from "./lib";

const BPS = 10_000;
const FEE = 0.0025;

const saved = z
  .object({
    cutoffs: z.record(z.string(), z.number()),
    partA: z.object({ pools: z.array(z.object({ pool: z.string() })) }),
  })
  .parse(JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")));

const client = openStudyClient(0);
const execPrice = (t: Trade) => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);
interface R {
  base: number;
  quote: number;
}

function walk(comp: R, trades: readonly Trade[]): R[] {
  const before: R[] = new Array(trades.length);
  let after = comp;
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i]!;
    const b = t.kind === "buy" ? { base: after.base + t.toAmount, quote: after.quote - t.fromAmount } : { base: after.base - t.fromAmount, quote: after.quote + t.toAmount };
    before[i] = b;
    after = b;
  }
  return before;
}

function out(t: Trade, r: R, f: number): number {
  const net = t.fromAmount * (1 - f);
  return t.kind === "buy" ? (r.base * net) / (r.quote + net) : (r.quote * net) / (r.base + net);
}

const rows = [];
for (const { pool } of saved.partA.pools) {
  const cutoff = saved.cutoffs[pool];
  if (cutoff === undefined) continue;
  const comp = await poolComposition(client, { pool: pool as never });
  if (comp.kind === "error") continue;
  const trades = await allTrades(client, { pool: pool as never, from: cutoff - HOUR, to: cutoff, maxPages: 5 });
  if (trades.kind === "error") continue;
  const items = trades.data.items.filter((t) => t.ts <= cutoff);
  const before = walk({ base: comp.data.baseBalance, quote: comp.data.quoteBalance }, items);

  const fee = (t: Trade, r: R) =>
    t.kind === "buy" ? 1 - (t.toAmount * r.quote) / (t.fromAmount * (r.base - t.toAmount)) : 1 - (t.toAmount * r.base) / (t.fromAmount * (r.quote - t.toAmount));
  const buyFees = items.map((t, i) => (t.kind === "buy" ? fee(t, before[i]!) * BPS : NaN)).filter((v) => !Number.isNaN(v));
  const sellFees = items.map((t, i) => (t.kind === "sell" ? fee(t, before[i]!) * BPS : NaN)).filter((v) => !Number.isNaN(v));

  const anchored = items.map((t, i) => {
    const r = before[i]!;
    const scale = Math.sqrt(r.base * r.quote);
    const mid = execPrice(t) / (1 + FEE * (t.kind === "buy" ? 1 : -1));
    const pinned = { base: scale / Math.sqrt(mid), quote: scale * Math.sqrt(mid) };
    return { size: (t.kind === "buy" ? t.fromAmount : t.fromAmount * mid) / pinned.quote, err: Math.abs(out(t, pinned, FEE) / t.toAmount - 1) * BPS };
  });
  const plain = items.map((t, i) => Math.abs(out(t, before[i]!, FEE) / t.toAmount - 1) * BPS);
  const q = (v: number[]) => ({ p10: quantile(v, 0.1), median: quantile(v, 0.5), p90: quantile(v, 0.9), p95: quantile(v, 0.95), n: v.length });
  rows.push({
    pool,
    quoteBalance: comp.data.quoteBalance,
    trades: items.length,
    impliedFeeBpsUnderComposition: { buys: q(buyFees), sells: q(sellFees) },
    // buy fee = f + offset and sell fee = f - offset, so f is the mean and the offset half the difference.
    feeFromSplitBps: ((quantile(buyFees, 0.5) ?? 0) + (quantile(sellFees, 0.5) ?? 0)) / 2,
    ratioOffsetBps: ((quantile(buyFees, 0.5) ?? 0) - (quantile(sellFees, 0.5) ?? 0)) / 2,
    outputErrorBpsAtCompositionReserves: q(plain),
    outputErrorBpsWithRatioPinned: q(anchored.map((a) => a.err)),
    outputErrorBpsRatioPinnedTradesOver0_1Pct: q(anchored.filter((a) => a.size > 0.001).map((a) => a.err)),
  });
}

save("fee-check", { rows });
for (const r of rows) {
  console.log(`${r.pool.slice(0, 6)}… trades ${r.trades}: fee from split ${r.feeFromSplitBps.toFixed(0)} bps, ratio offset ${r.ratioOffsetBps.toFixed(0)} bps; buys p10/med/p90 ${r.impliedFeeBpsUnderComposition.buys.p10?.toFixed(0)}/${r.impliedFeeBpsUnderComposition.buys.median?.toFixed(0)}/${r.impliedFeeBpsUnderComposition.buys.p90?.toFixed(0)} (n=${r.impliedFeeBpsUnderComposition.buys.n}); sells ${r.impliedFeeBpsUnderComposition.sells.p10?.toFixed(0)}/${r.impliedFeeBpsUnderComposition.sells.median?.toFixed(0)}/${r.impliedFeeBpsUnderComposition.sells.p90?.toFixed(0)} (n=${r.impliedFeeBpsUnderComposition.sells.n}); ratio pinned error median ${r.outputErrorBpsWithRatioPinned.median?.toFixed(2)} p95 ${r.outputErrorBpsWithRatioPinned.p95?.toFixed(2)} bps`);
}
client.close();
