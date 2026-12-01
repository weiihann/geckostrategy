// Zero-credit comparison of the two depth regressors on the cached Part B pages. Reads research/day1/reserve-rebuild.json.
// Old: Δe on the mean of two consecutive flows. New: Δe on the later trade's flow, the one that moved the price.
import { readFileSync } from "node:fs";
import { allTrades, type Trade } from "../../src/ingest/coingecko";
import { execPrice, fitDepth, side, signedFlow } from "../../src/engine/depth";
import { HOUR, openStudyClient, quantile, save } from "./lib";

const saved = JSON.parse(readFileSync("research/day1/reserve-rebuild.json", "utf8")) as {
  cutoffs: Record<string, number>;
  partB: { rows: { pool: string }[] };
};
const client = openStudyClient(0);

function fitDepthMeanFlow(trades: readonly Trade[]): number | null {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, n = 0;
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!, b = sorted[i + 1]!;
    if (a.ts === b.ts) continue;
    const x0 = (signedFlow(a) + signedFlow(b)) / 2;
    const x1 = side(b) - side(a);
    const y = Math.log(execPrice(b)) - Math.log(execPrice(a));
    xx += x0 * x0; xy += x0 * x1; xz += x0 * y; yy += x1 * x1; yz += x1 * y; n++;
  }
  const det = xx * yy - xy * xy;
  if (n < 10 || Math.abs(det) < 1e-18) return null;
  const invQ = (xz * yy - yz * xy) / det;
  return invQ > 0 ? 1 / invQ : null;
}

const rows = [];
for (const { pool } of saved.partB.rows) {
  const cutoff = saved.cutoffs[pool];
  if (cutoff === undefined) continue;
  const trades = await allTrades(client, { pool: pool as never, from: cutoff - HOUR, to: cutoff, maxPages: 1 });
  if (trades.kind === "error" || trades.data.items.length < 100) continue;
  const items = trades.data.items.filter((t) => t.ts <= cutoff);
  const fresh = fitDepth(items);
  const old = fitDepthMeanFlow(items);
  rows.push({ pool, trades: items.length, Q_new: fresh.Q, fee_new_bps: fresh.feeBps, Q_old: old, ratio_new_over_old: fresh.Q !== null && old !== null ? fresh.Q / old : null });
}
const ratios = rows.map((r) => r.ratio_new_over_old).filter((v): v is number => v !== null);
save("depth-regressor", { rows, newOverOld: { min: Math.min(...ratios), median: quantile(ratios, 0.5), max: Math.max(...ratios) } });
console.log("| pool | trades | Q old | Q new | new / old | fee new bps |");
console.log("|---|---|---|---|---|---|");
for (const r of rows) console.log(`| ${r.pool.slice(0, 6)}… | ${r.trades} | ${r.Q_old?.toFixed(1) ?? "rej"} | ${r.Q_new?.toFixed(1) ?? "rej"} | ${r.ratio_new_over_old?.toFixed(2) ?? "-"} | ${r.fee_new_bps?.toFixed(0) ?? "-"} |`);
console.log(`new over old: min ${Math.min(...ratios).toFixed(2)} median ${quantile(ratios, 0.5)?.toFixed(2)} max ${Math.max(...ratios).toFixed(2)} on ${ratios.length} pools; credits ${client.credits}`);
client.close();
