// Day-1 test 3. Can the current composition plus the event and trade feeds rebuild reserves
// well enough to predict real trade outputs? Also re-tunes the depth factor on more pools.
// Set DAY1_REPLAY=1 to rerun the analysis on cached pages at zero credits.
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  allLiquidityEvents,
  allTrades,
  listPoolsByCreation,
  poolComposition,
  type LiquidityEvent,
  type PoolAddress,
  type PoolComposition,
  type Trade,
} from "../../src/ingest/coingecko";
import { HOUR, openStudyClient, quantile, save } from "./lib";

const BPS = 10_000;

interface Reserves {
  base: number;
  quote: number;
}

/** Execution price in SOL per token, fee included. */
function execPrice(t: Trade): number {
  return t.kind === "buy" ? t.fromAmount / t.toAmount : t.toAmount / t.fromAmount;
}

/** Signed SOL flow: positive for a buy, negative for a sell. */
function flow(t: Trade): number {
  return t.kind === "buy" ? t.fromAmount : -t.toAmount;
}

function side(t: Trade): number {
  return t.kind === "buy" ? 1 : -1;
}

/**
 * Reserves before a trade, given the reserves after it. The pool keeps the input minus the
 * protocol share, which leaves the vault, so the walk removes `input * (1 - protocolShare)`.
 */
function undoTrade(t: Trade, after: Reserves, protocolShare: number): Reserves {
  return t.kind === "buy"
    ? { base: after.base + t.toAmount, quote: after.quote - t.fromAmount * (1 - protocolShare) }
    : { base: after.base - t.fromAmount * (1 - protocolShare), quote: after.quote + t.toAmount };
}

/** Reserves before a liquidity event, given the reserves after it. */
function undoEvent(e: LiquidityEvent, after: Reserves): Reserves {
  return e.kind === "remove"
    ? { base: after.base + e.baseAmount, quote: after.quote + e.quoteAmount }
    : { base: after.base - e.baseAmount, quote: after.quote - e.quoteAmount };
}

/** Tokens out for a buy, or SOL out for a sell, on constant product with total fee `f`. */
function predictedOut(t: Trade, before: Reserves, f: number): number {
  const net = t.fromAmount * (1 - f);
  return t.kind === "buy"
    ? (before.base * net) / (before.quote + net)
    : (before.quote * net) / (before.base + net);
}

/** The total fee that makes the constant-product model reproduce a trade exactly. */
function impliedFee(t: Trade, before: Reserves): number {
  return t.kind === "buy"
    ? 1 - (t.toAmount * before.quote) / (t.fromAmount * (before.base - t.toAmount))
    : 1 - (t.toAmount * before.base) / (t.fromAmount * (before.quote - t.toAmount));
}

/**
 * Walks backward from the current composition through trades and liquidity events.
 * Returns each trade with the reserves in force right before it, oldest first.
 */
function reconstruct(
  now: Reserves,
  trades: readonly Trade[],
  events: readonly LiquidityEvent[],
  protocolShare: number,
): { trade: Trade; before: Reserves }[] {
  const timeline = [
    ...trades.map((t) => ({ ts: t.ts, trade: t })),
    ...events.map((e) => ({ ts: e.ts, event: e })),
  ].sort((a, b) => b.ts - a.ts);
  let after = now;
  const out: { trade: Trade; before: Reserves }[] = [];
  for (const item of timeline) {
    if ("trade" in item) {
      const before = undoTrade(item.trade, after, protocolShare);
      out.push({ trade: item.trade, before });
      after = before;
    } else {
      after = undoEvent(item.event, after);
    }
  }
  return out.reverse();
}

interface FitAtProtocolShare {
  protocolShare: number;
  n: number;
  feeMedianBps: number;
  feeP10Bps: number;
  feeP90Bps: number;
  feeIqrBps: number;
  p95OutputErrorBps: number | null;
  /** Slope of implied fee against trade size. Zero means the reserves have the right absolute scale. */
  feeSizeSlope: number;
}

function fitAtProtocolShare(
  comp: Pick<PoolComposition, "baseBalance" | "quoteBalance">,
  trades: readonly Trade[],
  events: readonly LiquidityEvent[],
  protocolShare: number,
): FitAtProtocolShare {
  const steps = reconstruct({ base: comp.baseBalance, quote: comp.quoteBalance }, trades, events, protocolShare);
  const valid = steps.filter((s) => s.before.base > 0 && s.before.quote > 0 && flow(s.trade) !== 0);
  const fees = valid.map((s) => impliedFee(s.trade, s.before));
  const sizes = valid.map((s) => Math.abs(flow(s.trade)) / s.before.quote);
  const medianFee = quantile(fees, 0.5) ?? 0;
  const errors = valid
    .map((s) => Math.abs(predictedOut(s.trade, s.before, medianFee) / s.trade.toAmount - 1) * BPS)
    .filter((e) => e < 1_000);
  const pairs = valid.map((s, i) => [sizes[i]!, fees[i]!] as const).filter(([, f]) => Math.abs(f) < 0.2);
  const n = pairs.length;
  const su = pairs.reduce((a, [u]) => a + u, 0);
  const sf = pairs.reduce((a, [, f]) => a + f, 0);
  const suu = pairs.reduce((a, [u]) => a + u * u, 0);
  const suf = pairs.reduce((a, [u, f]) => a + u * f, 0);
  const feeSizeSlope = n > 2 && suu - (su * su) / n > 0 ? (suf - (su * sf) / n) / (suu - (su * su) / n) : 0;
  const p10 = quantile(fees, 0.1) ?? 0;
  const p90 = quantile(fees, 0.9) ?? 0;
  return {
    protocolShare,
    n: fees.length,
    feeMedianBps: medianFee * BPS,
    feeP10Bps: p10 * BPS,
    feeP90Bps: p90 * BPS,
    feeIqrBps: (p90 - p10) * BPS,
    p95OutputErrorBps: quantile(errors, 0.95),
    feeSizeSlope,
  };
}

const PROTOCOL_SHARES = [0, 0.0004, 0.0005, 0.001, 0.0015, 0.002, 0.0021, 0.0022, 0.0023, 0.0024, 0.0025];

interface DepthFit {
  Q: number | null;
  /** Fitted fee in basis points. */
  feeBps: number | null;
  n: number;
  rejected: string | null;
}

/** The approximate tier's fit: Δe = (d_i + d_{i+1}) / Q + f · (s_{i+1} - s_i), least squares without intercept. */
function depthFit(trades: readonly Trade[]): DepthFit {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  const rows: { x: [number, number]; y: number }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    rows.push({
      x: [(flow(a) + flow(b)) / 2, side(b) - side(a)],
      y: Math.log(execPrice(b)) - Math.log(execPrice(a)),
    });
  }
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0;
  for (const r of rows) {
    xx += r.x[0]! * r.x[0]!;
    xy += r.x[0]! * r.x[1]!;
    xz += r.x[0]! * r.y;
    yy += r.x[1]! * r.x[1]!;
    yz += r.x[1]! * r.y;
  }
  const det = xx * yy - xy * xy;
  if (rows.length < 10 || Math.abs(det) < 1e-18) return { Q: null, feeBps: null, n: rows.length, rejected: "degenerate" };
  const invQ = (xz * yy - yz * xy) / det;
  const fee = (xx * yz - xy * xz) / det;
  if (invQ <= 0) return { Q: null, feeBps: fee * BPS, n: rows.length, rejected: "slope not positive" };
  return { Q: 1 / invQ, feeBps: fee * BPS, n: rows.length, rejected: null };
}

interface RebuiltOk {
  pool: PoolAddress;
  createdAt: string;
  cutoff: number;
  quoteBalance: number;
  baseBalance: number;
  spotRatio: number;
  cgSpotQuote: number | null;
  cgSpotOverRatio: number | null;
  tradeMid: number | null;
  tradeMidOverRatio: number | null;
  trades: number;
  events: number;
  eventPages: number;
  eventsExhausted: boolean;
  fits: FitAtProtocolShare[];
  best: FitAtProtocolShare;
}
type RebuiltRow = { pool: PoolAddress; error: number } | RebuiltOk;
const isRebuiltOk = (r: RebuiltRow): r is RebuiltOk => !("error" in r);

interface FitOk extends DepthFit {
  pool: PoolAddress;
  quoteBalance: number;
  trades: number;
  sellers: number;
  quoteOverQ: number | null;
}
type FitRow = { pool: PoolAddress; error: true } | FitOk;
const isFitOk = (r: FitRow): r is FitOk => !("error" in r);

const client = openStudyClient(150);

const candidates = await listPoolsByCreation(client, {
  createdHourMin: 24,
  createdHourMax: 72,
  reserveUsdMin: 5_000,
  reserveUsdMax: 500_000,
});
if (candidates.kind === "error") throw new Error(`megafilter failed with status ${candidates.status}`);

/** A replay reuses the cutoffs saved by an earlier run, so every page is a cache hit. */
const previous: Record<string, number> =
  process.env.DAY1_REPLAY === "1"
    ? z.record(z.string(), z.number()).parse(JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")).cutoffs)
    : {};
const cutoffs: Record<string, number> = { ...previous };

/**
 * Composition first, then every trade up to that snapshot's instant. The composition was taken at
 * `cutoff`, so a backward walk from it through exactly these trades is complete.
 */
async function snapshot(pool: PoolAddress, maxTradePages: number, maxEventPages: number) {
  const comp = await poolComposition(client, { pool });
  if (comp.kind === "error") return { kind: "error" as const, status: comp.status };
  const cutoff = cutoffs[pool] ?? Date.now();
  cutoffs[pool] = cutoff;
  const trades = await allTrades(client, {
    pool,
    from: Math.max(comp.data.createdAt, cutoff - HOUR),
    to: cutoff,
    maxPages: maxTradePages,
  });
  if (trades.kind === "error") return { kind: "error" as const, status: trades.status };
  const events = await allLiquidityEvents(client, { pool, maxPages: maxEventPages });
  if (events.kind === "error") return { kind: "error" as const, status: events.status };
  return {
    kind: "ok" as const,
    comp: comp.data,
    trades: trades.data.items.filter((t) => t.ts <= cutoff),
    events: events.data,
    cutoff,
  };
}

// ---------- Part B: one trades page per candidate, which also shows which pools are active ----------

const fitRows: FitRow[] = [];
const firstPages = new Map<PoolAddress, Trade[]>();
for (const p of candidates.data) {
  const snap = await snapshot(p.pool, 1, 0);
  if (snap.kind === "error") {
    fitRows.push({ pool: p.pool, error: true });
    continue;
  }
  firstPages.set(p.pool, snap.trades);
  const fit = depthFit(snap.trades);
  fitRows.push({
    pool: p.pool,
    quoteBalance: snap.comp.quoteBalance,
    trades: snap.trades.length,
    sellers: new Set(snap.trades.filter((t) => t.kind === "sell").map((t) => t.txFrom)).size,
    ...fit,
    quoteOverQ: fit.Q === null ? null : snap.comp.quoteBalance / fit.Q,
  });
}

// ---------- Part A: rebuild the five most active pools ----------

const active = [...firstPages.entries()]
  .filter(([, t]) => t.length >= 200)
  .sort((a, b) => b[1].length - a[1].length)
  .slice(0, 5);

const rebuilt: RebuiltRow[] = [];
for (const [pool] of active) {
  const snap = await snapshot(pool, 5, 10);
  if (snap.kind === "error") {
    rebuilt.push({ pool, error: snap.status });
    continue;
  }
  const spotRatio = snap.comp.quoteBalance / snap.comp.baseBalance;
  const tradeMid = quantile(
    [...snap.trades].sort((a, b) => b.ts - a.ts).slice(0, 20).map(execPrice),
    0.5,
  );
  const fits = PROTOCOL_SHARES.map((s) => fitAtProtocolShare(snap.comp, snap.trades, snap.events.items, s));
  const best = fits.reduce((a, b) => (Math.abs(b.feeSizeSlope) < Math.abs(a.feeSizeSlope) ? b : a));
  rebuilt.push({
    pool,
    createdAt: new Date(snap.comp.createdAt).toISOString(),
    cutoff: snap.cutoff,
    quoteBalance: snap.comp.quoteBalance,
    baseBalance: snap.comp.baseBalance,
    spotRatio,
    cgSpotQuote: snap.comp.basePriceQuote,
    cgSpotOverRatio: snap.comp.basePriceQuote === null ? null : snap.comp.basePriceQuote / spotRatio,
    tradeMid,
    tradeMidOverRatio: tradeMid === null ? null : tradeMid / spotRatio,
    trades: snap.trades.length,
    events: snap.events.items.length,
    eventPages: snap.events.pages,
    eventsExhausted: snap.events.exhausted,
    fits,
    best,
  });
}

const dense = fitRows.filter(isFitOk).filter((r) => r.trades >= 300 && r.rejected === null);
const ratios = dense.map((r) => r.quoteOverQ).filter((v): v is number => v !== null);
const fittedFees = dense.map((r) => r.feeBps ?? NaN).filter((v) => !Number.isNaN(v));
const ok = rebuilt.filter(isRebuiltOk);

save("reserve-rebuild", {
  cutoffs,
  partA: {
    tested: rebuilt.length,
    passingUnder25Bps: ok.filter((r) => (r.best.p95OutputErrorBps ?? Infinity) < 25).length,
    pools: rebuilt,
  },
  partB: {
    pools: fitRows.length,
    dense: dense.length,
    rejected: fitRows.filter(isFitOk).filter((r) => r.rejected !== null).length,
    quoteOverQ: {
      min: ratios.length ? Math.min(...ratios) : null,
      p25: quantile(ratios, 0.25),
      median: quantile(ratios, 0.5),
      max: ratios.length ? Math.max(...ratios) : null,
    },
    fittedFeeBps: { median: quantile(fittedFees, 0.5) },
    rows: fitRows,
  },
  credits: client.credits,
});

const range = (v: number[]) => `${v.length ? Math.min(...v).toFixed(3) : "-"} / ${quantile(v, 0.25)?.toFixed(3) ?? "-"} / ${quantile(v, 0.5)?.toFixed(3) ?? "-"} / ${v.length ? Math.max(...v).toFixed(3) : "-"}`;

console.log(`Part A: rebuild on ${rebuilt.length} active pools`);
console.log("| pool | quote SOL | cgSpot/ratio | mid/ratio | trades | events | best protocol share | fee bps p10/med/p90 | IQR | p95 err | slope |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
for (const r of rebuilt) {
  if (!isRebuiltOk(r)) {
    console.log(`| ${r.pool.slice(0, 6)}… | error ${r.error} | | | | | | | | | |`);
    continue;
  }
  const b = r.best;
  console.log(
    `| ${r.pool.slice(0, 6)}… | ${r.quoteBalance.toFixed(2)} | ${r.cgSpotOverRatio?.toFixed(4)} | ${r.tradeMidOverRatio?.toFixed(4)} | ${r.trades} | ${r.events} | ${b.protocolShare} | ${b.feeP10Bps.toFixed(0)}/${b.feeMedianBps.toFixed(0)}/${b.feeP90Bps.toFixed(0)} | ${b.feeIqrBps.toFixed(0)} | ${b.p95OutputErrorBps?.toFixed(1)} | ${b.feeSizeSlope.toExponential(2)} |`,
  );
}
console.log("\nProtocol share sweep per pool (share: fee p10/med/p90 bps, IQR, p95 err, slope):");
for (const r of ok) {
  console.log(` ${r.pool.slice(0, 6)}…`);
  for (const f of r.fits) {
    console.log(`   ${f.protocolShare}: ${f.feeP10Bps.toFixed(0)}/${f.feeMedianBps.toFixed(0)}/${f.feeP90Bps.toFixed(0)}  IQR ${f.feeIqrBps.toFixed(0)}  p95 ${f.p95OutputErrorBps?.toFixed(1) ?? "-"}  slope ${f.feeSizeSlope.toExponential(2)}`);
  }
}
console.log(
  `\nPart B: depth fit on ${fitRows.length} pools, ${dense.length} with a full page. Quote balance over fitted Q as min/p25/median/max: ${range(ratios)}. Fitted fee median ${quantile(fittedFees, 0.5)?.toFixed(0) ?? "-"} bps.`,
);
console.log(`credits ${client.credits}`);
client.close();
