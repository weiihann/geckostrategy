// Usage: bun run scripts/probe.ts <path> [key=value ...]
// Prints a shape sketch of one CoinGecko response. The raw body lands in the SQLite cache.
import { mkdirSync } from "node:fs";
import { openClient, type Query } from "../src/ingest/client";
import { readApiKey } from "../src/ingest/config";

const [path, ...pairs] = process.argv.slice(2);
if (!path) throw new Error("usage: bun run scripts/probe.ts <path> [key=value ...]");

const params: Query = Object.fromEntries(
  pairs.map((pair) => {
    const i = pair.indexOf("=");
    return [pair.slice(0, i), pair.slice(i + 1)];
  }),
);

/** Replaces long strings and deep objects with a size note so the sketch stays short. */
export function sketch(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    return value.length === 0 ? [] : [sketch(value[0], depth + 1), `...${value.length} items`];
  }
  if (value !== null && typeof value === "object") {
    if (depth > 4) return "{...}";
    return Object.fromEntries(
      Object.entries(value).slice(0, 40).map(([key, v]) => [key, sketch(v, depth + 1)]),
    );
  }
  if (typeof value === "string" && value.length > 60) return `str(${value.length})`;
  return value;
}

mkdirSync("data", { recursive: true });
const client = openClient({
  dbPath: "data/coingecko.sqlite",
  apiKey: readApiKey(process.env),
  maxCredits: 10,
});
const page = await client.get(path, params);
console.log(
  JSON.stringify(
    { status: page.status, cached: page.cached, credits: client.credits, shape: sketch(page.body) },
    null,
    2,
  ),
);
client.close();
