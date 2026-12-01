// Fills the parsed tables for a creation window from the cached CoinGecko pages.
// Usage: bun run ingest -- --from <ISO or date> --to <ISO or date> [--source recorded|megafilter|auto] [--max-credits 2000]
import { openClient } from "./client";
import { readApiKey } from "./config";
import { ingestWindow, type SourceOption } from "./ingest";
import { log } from "./log";
import { openStore } from "./store";

const USAGE =
  "Usage: bun run ingest -- --from <ISO or date> --to <ISO or date> [--source recorded|megafilter|auto] [--max-credits 2000]";
const DB_PATH = "data/coingecko.sqlite";

const SOURCES: readonly SourceOption[] = ["recorded", "megafilter", "auto"];

/** Accepts `YYYY-MM-DD` as UTC midnight or any ISO instant. */
export function parseInstant(text: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`"${text}" is not an ISO date or time`);
  return ms;
}

export interface IngestArgs {
  from: number;
  to: number;
  source: SourceOption;
  maxCredits: number;
}

export function parseArgs(argv: readonly string[]): IngestArgs {
  const args: IngestArgs = { from: Number.NaN, to: Number.NaN, source: "auto", maxCredits: 2000 };
  const value = (flag: string, v: string | undefined): string => {
    if (v === undefined) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const next = argv[i + 1];
    if (flag === "--from") {
      args.from = parseInstant(value(flag, next));
      i++;
    } else if (flag === "--to") {
      args.to = parseInstant(value(flag, next));
      i++;
    } else if (flag === "--source") {
      const source = value(flag, next);
      if (!SOURCES.includes(source as SourceOption)) throw new Error(`--source must be one of ${SOURCES.join(", ")}`);
      args.source = source as SourceOption;
      i++;
    } else if (flag === "--max-credits") {
      args.maxCredits = Number(value(flag, next));
      i++;
    } else {
      throw new Error(`Unknown argument "${flag}"`);
    }
  }
  if (!Number.isFinite(args.from) || !Number.isFinite(args.to)) throw new Error("Both --from and --to are required");
  if (args.from >= args.to) throw new Error("--to must be after --from");
  if (!Number.isInteger(args.maxCredits) || args.maxCredits < 1) throw new Error("--max-credits must be a whole number of at least 1");
  return args;
}

const args = (() => {
  try {
    return parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    process.exit(2);
  }
})();

const store = openStore(DB_PATH);
const client = openClient({ dbPath: DB_PATH, apiKey: readApiKey(process.env), maxCredits: args.maxCredits });
const report = await ingestWindow({ client, store, from: args.from, to: args.to, source: args.source });
log("ingest.done", { ...report });
console.log(JSON.stringify(report));
client.close();
store.close();
