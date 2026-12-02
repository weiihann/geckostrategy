import { Database } from "bun:sqlite";
import { log } from "./log";

/** Query parameters. Undefined and empty values are dropped. Keys are sorted, so one request maps to one URL. */
export type Query = Record<string, string | number | boolean | undefined>;

export interface Page {
  /** Full request URL. This is the cache key. */
  readonly url: string;
  readonly status: number;
  /** Parsed JSON when the body is JSON, otherwise the raw text. */
  readonly body: unknown;
  /** True when SQLite answered and no credit was spent. */
  readonly cached: boolean;
  /** Unix milliseconds of the fetch that produced this page. */
  readonly fetchedAt: number;
  /** Credits this call spent, retries included. Zero when the cache answered. */
  readonly credits: number;
}

export interface ClientOptions {
  readonly dbPath: string;
  readonly apiKey: string;
  readonly baseUrl?: string;
  /** Credits this process may spend. The client refuses the call that would exceed it. */
  readonly maxCredits?: number;
  /** Minimum spacing between two network calls. The Analyst plan allows 500 per minute, which is 120 ms. */
  readonly minIntervalMs?: number;
  /** The network. Tests answer from fixtures through it. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface GetOptions {
  /** Skip the read cache for this call. For relative-time queries whose URL repeats while its meaning moves. The page is still stored. */
  fresh?: boolean | undefined;
  /** Answer from the cache only when the stored page is at most this old. For live figures such as reserves and prices. */
  maxAgeMs?: number | undefined;
}

export interface CoinGeckoClient {
  get(path: string, params?: Query, options?: GetOptions): Promise<Page>;
  /** HTTP calls made by this process, retries included. */
  readonly credits: number;
  close(): void;
}

interface PageRow {
  readonly status: number;
  readonly body: string;
  readonly fetched_at: number;
}

const BASE_URL = "https://pro-api.coingecko.com/api/v3";
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 2;

export function buildUrl(baseUrl: string, path: string, params: Query): string {
  const search = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return `${baseUrl}${path}${query ? `?${query}` : ""}`;
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Opens the raw-response cache. Every response is stored by URL in one SQLite table.
 * A stored 200 answers later requests for the same URL without a network call.
 * A stored error is kept for the record and does not answer later requests.
 */
export function openClient(options: ClientOptions): CoinGeckoClient {
  const baseUrl = options.baseUrl ?? BASE_URL;
  const maxCredits = options.maxCredits ?? 250;
  const minIntervalMs = options.minIntervalMs ?? 120;
  const send = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const redact = (text: string): string => text.split(options.apiKey).join("[redacted]");

  const db = new Database(options.dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  // The recorder timer and an ingest may hold the file; wait instead of failing.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (
      url        TEXT    PRIMARY KEY,
      fetched_at INTEGER NOT NULL,
      status     INTEGER NOT NULL,
      body       TEXT    NOT NULL
    )
  `);
  const selectPage = db.prepare<PageRow, [string]>(
    "SELECT status, body, fetched_at FROM pages WHERE url = ?",
  );
  const insertError = db.prepare(
    "INSERT OR IGNORE INTO pages (url, fetched_at, status, body) VALUES (?, ?, ?, ?)",
  );
  const upsertOk = db.prepare(`
    INSERT INTO pages (url, fetched_at, status, body) VALUES (?, ?, ?, ?)
    ON CONFLICT (url) DO UPDATE SET
      fetched_at = excluded.fetched_at,
      status     = excluded.status,
      body       = excluded.body
  `);

  let credits = 0;
  // One turn per call: every caller waits for the previous caller's interval, so concurrent
  // callers cannot burst past the plan's rate limit.
  let turn: Promise<void> = Promise.resolve();
  function throttle(): Promise<void> {
    const mine = turn.then(() => Bun.sleep(minIntervalMs));
    turn = mine;
    return mine;
  }

  async function get(path: string, params: Query = {}, request: GetOptions = {}): Promise<Page> {
    const url = buildUrl(baseUrl, path, params);
    const hit = request.fresh ? null : selectPage.get(url);
    const young = hit !== null && (request.maxAgeMs === undefined || Date.now() - hit.fetched_at <= request.maxAgeMs);
    if (hit && hit.status === 200 && young) {
      return { url, status: 200, body: parseBody(hit.body), cached: true, fetchedAt: hit.fetched_at, credits: 0 };
    }
    if (credits >= maxCredits) {
      throw new Error(`Credit budget of ${maxCredits} reached. No call was made for ${path}.`);
    }

    for (let attempt = 0; ; attempt++) {
      await throttle();
      credits++;
      const res = await send(url, { headers: { "x-cg-pro-api-key": options.apiKey } });
      const text = await res.text();
      const fetchedAt = Date.now();
      if (res.ok) upsertOk.run(url, fetchedAt, res.status, text);
      else insertError.run(url, fetchedAt, res.status, text);

      log("coingecko.get", { path, status: res.status, credits, attempt });
      if (res.ok) return { url, status: res.status, body: parseBody(text), cached: false, fetchedAt, credits: attempt + 1 };
      if (!RETRYABLE.has(res.status) || attempt >= MAX_RETRIES) {
        log("coingecko.error", { path, status: res.status, body: redact(text).slice(0, 500) });
        return { url, status: res.status, body: parseBody(text), cached: false, fetchedAt, credits: attempt + 1 };
      }
      log("coingecko.retry", { path, status: res.status, body: redact(text).slice(0, 500) });
      await Bun.sleep(2000);
    }
  }

  return {
    get,
    get credits() {
      return credits;
    },
    close() {
      db.close();
    },
  };
}

/** What the typed endpoints need from a client: one GET. A metered view and the process client both qualify. */
export type CoinGeckoGet = Pick<CoinGeckoClient, "get">;

export interface Meter extends CoinGeckoGet {
  /** Credits spent through this view. */
  readonly spent: number;
}

/**
 * A view of the client that counts the credits one piece of work spends and refuses calls past `budget`. The process
 * cap protects the plan; this keeps one run or stress test from eating what every other request needs.
 */
export function meter(client: CoinGeckoGet, budget: number): Meter {
  let spent = 0;
  return {
    async get(path, params, options) {
      if (spent >= budget) throw new BudgetError(budget);
      const page = await client.get(path, params, options);
      spent += page.credits;
      return page;
    },
    get spent() {
      return spent;
    },
  };
}

export class BudgetError extends Error {
  constructor(readonly budget: number) {
    super(`This request reached its budget of ${budget.toLocaleString("en-US")} CoinGecko credits.`);
  }
}
