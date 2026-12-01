// Day-1 test 1. Do pools that lost their liquidity keep their candles and trades?
// Decision it drives: the default pool group is every pool in the creation window when dead pools
// keep data, and only pools recorded from 2 Dec onward when they do not.
import { allPoolsInWindow, liquidityEvents, poolOhlcv, tokenOhlcv, tradesRange } from "../../src/ingest/coingecko";
import { DAY, candleSummary, eventCountSummary, openStudyClient, save, tradeSummary } from "./lib";

const client = openStudyClient(110);
const now = Date.now();

const listed = await allPoolsInWindow(client, {
  createdHourMin: 24 * 60,
  createdHourMax: 24 * 90,
  maxPages: 5,
});
if (listed.kind === "error") {
  save("dead-pools", { error: listed });
  throw new Error(`megafilter failed with status ${listed.status}`);
}

const rows = listed.data.items;
const dead = rows.filter((r) => r.reserveUsd !== null && r.reserveUsd < 100).slice(0, 20);

const pools = [];
for (const [i, r] of dead.entries()) {
  const probe = i < 5;
  const ohlcv = await poolOhlcv(client, {
    pool: r.pool,
    timeframe: "hour",
    beforeTimestamp: (r.createdAt + 7 * DAY) / 1000,
  });
  const token = await tokenOhlcv(client, {
    token: r.baseToken,
    timeframe: "day",
    beforeTimestamp: now / 1000,
    includeInactiveSource: true,
  });
  const trades = await tradesRange(client, {
    pool: r.pool,
    from: r.createdAt,
    to: r.createdAt + 7 * DAY,
    cursor: undefined,
  });
  const tokenNoFlag = probe
    ? await tokenOhlcv(client, { token: r.baseToken, timeframe: "day", beforeTimestamp: now / 1000 })
    : null;
  const liquidity = probe
    ? await liquidityEvents(client, { pool: r.pool, cursor: undefined })
    : null;
  pools.push({
    pool: r.pool,
    baseToken: r.baseToken,
    createdAt: new Date(r.createdAt).toISOString(),
    ageDays: Math.round((now - r.createdAt) / DAY),
    reserveUsd: r.reserveUsd,
    ohlcv: candleSummary(ohlcv),
    tokenOhlcv: candleSummary(token),
    tokenOhlcvNoFlag: tokenNoFlag === null ? null : candleSummary(tokenNoFlag),
    trades: tradeSummary(trades),
    liquidity: liquidity === null ? null : eventCountSummary(liquidity),
  });
}

const keepBoth = pools.filter((p) => p.ohlcv.rows > 0 && p.trades.rows > 0).length;
const keepOhlcv = pools.filter((p) => p.ohlcv.rows > 0).length;
const keepTrades = pools.filter((p) => p.trades.rows > 0).length;

const result = {
  window: { createdDaysAgo: [60, 90], listed: rows.length, pages: listed.data.pages, exhausted: listed.data.exhausted },
  listedUnder100: rows.filter((r) => r.reserveUsd !== null && r.reserveUsd < 100).length,
  tested: pools.length,
  keepBoth,
  keepOhlcv,
  keepTrades,
  decision: keepBoth >= Math.max(1, pools.length * 0.8) ? "dead pools keep data: default group is every pool in the window" : "dead pools lost data: default group is pools recorded from 2 Dec onward, older windows get a bias warning",
  credits: client.credits,
  pools,
};
save("dead-pools", result);

console.log(`listed ${rows.length} pools created 60-90 days ago (${listed.data.pages} pages), ${result.listedUnder100} under $100`);
console.log(`tested ${pools.length}: ohlcv ${keepOhlcv}, trades ${keepTrades}, both ${keepBoth}`);
console.log(result.decision);
console.log(`credits ${client.credits}`);
console.log("\n| pool | age d | reserve $ | ohlcv h | first candle | last candle | token d | trades | first trade |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const p of pools) {
  console.log(`| ${p.pool.slice(0, 6)}… | ${p.ageDays} | ${p.reserveUsd?.toFixed(2)} | ${p.ohlcv.rows} | ${p.ohlcv.first ?? ""} | ${p.ohlcv.last ?? ""} | ${p.tokenOhlcv.rows} | ${p.trades.rows} | ${p.trades.first ?? ""} |`);
}
client.close();
