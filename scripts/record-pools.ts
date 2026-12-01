// Records PumpSwap pools created in the last N complete hours into recorded_pools. Idempotent on pool address.
// Usage: bun run scripts/record-pools.ts [hours=1]
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { openClient } from "../src/ingest/client";
import { readApiKey } from "../src/ingest/config";
import { allPoolsInWindow } from "../src/ingest/coingecko";
import { log } from "../src/ingest/log";

const hours = Number(process.argv[2] ?? 1);
mkdirSync("data", { recursive: true });
const db = new Database("data/coingecko.sqlite", { create: true });
db.exec(`
  CREATE TABLE IF NOT EXISTS recorded_pools (
    pool              TEXT PRIMARY KEY,
    base_token        TEXT NOT NULL,
    dex               TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    first_seen_at     INTEGER NOT NULL,
    reserve_usd_at_seen REAL
  )
`);
const insert = db.prepare(
  "INSERT OR IGNORE INTO recorded_pools (pool, base_token, dex, created_at, first_seen_at, reserve_usd_at_seen) VALUES (?, ?, ?, ?, ?, ?)",
);
const client = openClient({
  dbPath: "data/coingecko.sqlite",
  apiKey: readApiKey(process.env),
  maxCredits: 200,
});

let listed = 0;
let fresh = 0;
for (let h = hours; h >= 1; h--) {
  const r = await allPoolsInWindow(client, { createdHourMin: h - 1, createdHourMax: h, maxPages: 15, fresh: true });
  if (r.kind === "error") {
    log("recorder.list_failed", { hour: h, status: r.status });
    continue;
  }
  listed += r.data.items.length;
  for (const p of r.data.items) {
    const run = insert.run(p.pool, p.baseToken, p.dex, p.createdAt, Date.now(), p.reserveUsd);
    if (run.changes > 0) fresh++;
  }
}
const total = db.prepare<{ n: number }, []>("SELECT count(*) AS n FROM recorded_pools").get()?.n ?? 0;
log("recorder.run", { hours, listed, fresh, total, credits: client.credits, exhaustedWindow: hours });
console.log(JSON.stringify({ hours, listed, fresh, total, credits: client.credits }));
client.close();
db.close();
