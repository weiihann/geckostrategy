// Zero-credit follow-up: does same-second ordering explain the remaining output error?
import { readFileSync } from "node:fs";
import { allTrades, type Trade } from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, quantile } from "./lib";

const BPS = 10_000;
const FEE = 0.0025;
const cutoffs: Record<string, number> = JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")).cutoffs;
const pools: { pool: string; baseBalance: number; quoteBalance: number }[] =
  JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")).partA.pools;
const client = openStudyClient(0);

const execPrice = (t: Trade) => (t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount);
interface R { base: number; quote: number }

for (const p of pools) {
  const cutoff = cutoffs[p.pool];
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
  const out = (t: Trade, r: R, f: number) => { const net = t.fromAmount * (1 - f); return t.kind === "buy" ? (r.base * net) / (r.quote + net) : (r.quote * net) / (r.base + net); };
  const rows = items.map((t, i) => {
    const r = before[i]!;
    const scale = Math.sqrt(r.base * r.quote);
    const mid = execPrice(t) / (1 + FEE * (t.kind === "buy" ? 1 : -1));
    const pinned = { base: scale / Math.sqrt(mid), quote: scale * Math.sqrt(mid) };
    const isolated = (i === 0 || items[i - 1]!.ts !== t.ts) && (i === items.length - 1 || items[i + 1]!.ts !== t.ts);
    return { size: (t.kind === "buy" ? t.fromAmount : t.fromAmount * mid) / pinned.quote, err: Math.abs(out(t, pinned, FEE) / t.toAmount - 1) * BPS, isolated, kind: t.kind };
  });
  const q = (v: number[]) => `${quantile(v, 0.5)?.toFixed(1)} / ${quantile(v, 0.95)?.toFixed(1)}`;
  for (const [lo, hi] of [[0.0001, 0.001], [0.001, 0.01], [0.01, 1]] as const) {
    const iso = rows.filter((r) => r.isolated && r.size >= lo && r.size < hi).map((r) => r.err);
    const shared = rows.filter((r) => !r.isolated && r.size >= lo && r.size < hi).map((r) => r.err);
    const isoBuys = rows.filter((r) => r.isolated && r.size >= lo && r.size < hi && r.kind === "buy").map((r) => r.err);
    console.log(`${p.pool.slice(0, 6)}… size ${lo * 100}%-${hi * 100}%: isolated n=${iso.length} median/p95 ${q(iso)} | shared-second n=${shared.length} ${q(shared)} | isolated buys n=${isoBuys.length} ${q(isoBuys)}`);
  }
}
client.close();
