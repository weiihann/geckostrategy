// Records PumpSwap pools created in the last N complete hours into recorded_pools. Idempotent on pool address.
// Usage: bun run scripts/record-pools.ts [hours=1]
import { mkdirSync } from "node:fs";
import { openClient } from "../src/ingest/client";
import { readApiKey } from "../src/ingest/config";
import { listLaunches, recordedPools, recordPools } from "../src/ingest/launches";
import { log } from "../src/ingest/log";

const DB_PATH = "data/coingecko.sqlite";
const hours = Number(process.argv[2] ?? 1);
mkdirSync("data", { recursive: true });
const client = openClient({ dbPath: DB_PATH, apiKey: readApiKey(process.env), maxCredits: 200 });

const nowMs = Date.now();
const listed = await listLaunches(client, { fromMs: nowMs - hours * 3_600_000, toMs: nowMs, nowMs });
if (listed.kind === "error") {
  log("recorder.list_failed", { hours, status: listed.status });
} else {
  const fresh = recordPools(DB_PATH, listed.data, "recorder", nowMs);
  const total = recordedPools(DB_PATH, 0, Number.MAX_SAFE_INTEGER).length;
  log("recorder.run", { hours, listed: listed.data.length, fresh, total, credits: client.credits });
  console.log(JSON.stringify({ hours, listed: listed.data.length, fresh, total, credits: client.credits }));
}
client.close();
