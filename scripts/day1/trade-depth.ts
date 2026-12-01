// Day-1 test 2. How far back does trades/range go? Finds the oldest trade on three old PumpSwap pools.
import { listPoolsByCreation, tradesRange, type PoolRow } from "../../src/ingest/coingecko";
import { DAY, HOUR, openStudyClient, save } from "./lib";

const client = openStudyClient(60);

const windows = [
  { label: "about 12 months old", min: 24 * 365, max: 24 * 395 },
  { label: "about 17 months old", min: 24 * 505, max: 24 * 535 },
  { label: "about 20 months old, PumpSwap launch", min: 24 * 600, max: 24 * 640 },
];

const results = [];
for (const w of windows) {
  const listed = await listPoolsByCreation(client, { createdHourMin: w.min, createdHourMax: w.max });
  if (listed.kind === "error") {
    results.push({ window: w, error: listed.status });
    continue;
  }
  const alive = listed.data.filter((r: PoolRow) => r.reserveUsd !== null);
  const pick = alive.sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0] ?? listed.data[0];
  if (pick === undefined) {
    results.push({ window: w, listed: 0 });
    continue;
  }
  // Page 1 holds the newest 300 trades of a window, so a 30-day window cannot show the oldest trade.
  // Probe growing windows from creation instead. The first one with rows bounds the oldest trade.
  const spans = [HOUR, DAY - HOUR, 30 * DAY, 30 * DAY, 90 * DAY, 180 * DAY];
  let from = pick.createdAt;
  let found = false;
  let probes = 0;
  for (const span of spans) {
    const r = await tradesRange(client, { pool: pick.pool, from, to: from + span, cursor: undefined });
    probes++;
    if (r.kind === "error") {
      results.push({ window: w, pool: pick.pool, createdAt: new Date(pick.createdAt).toISOString(), reserveUsd: pick.reserveUsd, probes, error: r.status });
      found = true;
      break;
    }
    const oldest = r.data.items[0]?.ts;
    if (oldest !== undefined) {
      found = true;
      results.push({
        window: w,
        pool: pick.pool,
        createdAt: new Date(pick.createdAt).toISOString(),
        reserveUsd: pick.reserveUsd,
        listedInWindow: listed.data.length,
        probes,
        probedFrom: new Date(from).toISOString(),
        oldestTrade: new Date(oldest).toISOString(),
        lagFromCreationSeconds: (oldest - pick.createdAt) / 1000,
        rows: r.data.items.length,
        morePages: r.data.nextCursor !== null,
      });
      break;
    }
    from += span;
  }
  if (!found) results.push({ window: w, pool: pick.pool, probes, oldestTrade: null });
}

save("trade-depth", { credits: client.credits, results });
for (const r of results) console.log(JSON.stringify(r));
console.log(`credits ${client.credits}`);
client.close();
