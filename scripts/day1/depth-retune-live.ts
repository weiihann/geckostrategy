// Re-tunes the fill depth factor on 20 pools with dense trading. About 21 credits.
import { allTrades, listPoolsByCreation, poolComposition } from "../../src/ingest/coingecko";
import { fitDepth, pairDepth } from "./depth";
import { HOUR, openStudyClient, quantile, save } from "./lib";

const client = openStudyClient(30);
const to = Date.now();
// The volume floor this run meant to ask for was never sent, so the listing it cached is filtered on reserve only.
const listed = await listPoolsByCreation(client, { createdHourMin: 24, createdHourMax: 24 * 14, reserveUsdMin: 10_000 });
if (listed.kind === "error") throw new Error(`megafilter ${listed.status}`);

const rows = [];
for (const p of listed.data) {
  const comp = await poolComposition(client, { pool: p.pool });
  const trades = await allTrades(client, { pool: p.pool, from: to - HOUR, to, maxPages: 2 });
  if (comp.kind === "error" || trades.kind === "error") continue;
  const items = trades.data.items.filter((t) => t.ts <= to);
  const fit = fitDepth(items);
  const pairs = pairDepth(items);
  // Readable pairs: the moving trade is over 0.2% of the fitted depth.
  const readable = (q: number[], cap: number) => q.filter((v) => v > 0 && v < 500 * cap);
  const pq = fit.Q === null ? null : quantile(readable(pairs.quote, fit.Q), 0.5);
  const pb = fit.Q === null ? null : quantile(readable(pairs.base, fit.Q), 0.5);
  rows.push({
    pool: p.pool,
    createdAt: new Date(p.createdAt).toISOString(),
    quoteBalance: comp.data.quoteBalance,
    baseBalance: comp.data.baseBalance,
    trades: items.length,
    Q: fit.Q,
    feeBps: fit.feeBps,
    rejected: fit.rejected,
    pairQuote: pq,
    pairBaseInQuote: pb === null ? null : (pb * comp.data.quoteBalance) / comp.data.baseBalance,
    quoteOverQ: fit.Q === null ? null : comp.data.quoteBalance / fit.Q,
  });
}

const ok = rows.filter((r) => r.Q !== null && r.rejected === null);
const rq = ok.map((r) => r.quoteOverQ!).filter((v) => Number.isFinite(v));
const fees = ok.map((r) => r.feeBps!).filter((v) => Number.isFinite(v) && v > -50 && v < 150);
const pairOverQ = ok.filter((r) => r.pairQuote !== null).map((r) => r.pairQuote! / r.Q!);
const fmt = (v: number[]) => `n=${v.length} min ${Math.min(...v).toFixed(2)} p25 ${quantile(v, 0.25)?.toFixed(2)} median ${quantile(v, 0.5)?.toFixed(2)} p75 ${quantile(v, 0.75)?.toFixed(2)} max ${Math.max(...v).toFixed(2)}`;

console.log("| pool | created | trades | quote SOL | Q fit | fee bps | pair Q | quote/Q |");
console.log("|---|---|---|---|---|---|---|---|");
for (const r of rows) console.log(`| ${r.pool.slice(0, 6)}… | ${r.createdAt.slice(5, 16)} | ${r.trades} | ${r.quoteBalance.toFixed(1)} | ${r.Q?.toFixed(1) ?? r.rejected} | ${r.feeBps?.toFixed(0) ?? "-"} | ${r.pairQuote?.toFixed(1) ?? "-"} | ${r.quoteOverQ?.toFixed(2) ?? "-"} |`);
console.log(`\nquote balance over fitted Q: ${fmt(rq)}`);
console.log(`pair depth over fitted Q:    ${fmt(pairOverQ)}`);
console.log(`fitted fee bps:               ${fmt(fees)}`);
save("depth-retune", { to: new Date(to).toISOString(), rows, quoteOverQ: rq, pairOverQ, fees, credits: client.credits });
console.log(`credits ${client.credits}`);
client.close();
