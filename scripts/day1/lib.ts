import { mkdirSync, writeFileSync } from "node:fs";
import { openClient, type CoinGeckoClient } from "../../src/ingest/client";
import { readApiKey } from "../../src/ingest/config";
import type { ApiResult, Candle, Paged, Trade } from "../../src/ingest/coingecko";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function openStudyClient(maxCredits: number): CoinGeckoClient {
  mkdirSync("data", { recursive: true });
  return openClient({
    dbPath: "data/coingecko.sqlite",
    apiKey: readApiKey(process.env),
    maxCredits,
  });
}

export function save(name: string, result: object): void {
  mkdirSync("research/day1", { recursive: true });
  writeFileSync(
    `research/day1/${name}.json`,
    JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2),
  );
}

export interface Summary {
  status: number;
  rows: number;
  first: string | null;
  last: string | null;
  hasNext?: boolean;
}

export function candleSummary(r: ApiResult<Candle[]>): Summary {
  if (r.kind === "error") return { status: r.status, rows: 0, first: null, last: null };
  const first = r.data[0]?.[0];
  const last = r.data.at(-1)?.[0];
  return {
    status: 200,
    rows: r.data.length,
    first: first === undefined ? null : new Date(first * 1000).toISOString(),
    last: last === undefined ? null : new Date(last * 1000).toISOString(),
  };
}

export function tradeSummary(r: ApiResult<Paged<Trade>>): Summary {
  if (r.kind === "error") return { status: r.status, rows: 0, first: null, last: null };
  const ts = r.data.items.map((t) => t.ts);
  const first = ts[0];
  const last = ts.at(-1);
  return {
    status: 200,
    rows: r.data.items.length,
    first: first === undefined ? null : new Date(first).toISOString(),
    last: last === undefined ? null : new Date(last).toISOString(),
    hasNext: r.data.nextCursor !== null,
  };
}

export function eventCountSummary(r: ApiResult<Paged<unknown>>): Summary {
  return r.kind === "error"
    ? { status: r.status, rows: 0, first: null, last: null }
    : { status: 200, rows: r.data.items.length, first: null, last: null };
}

export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}
