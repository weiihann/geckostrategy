import { Database } from "bun:sqlite";
import { log } from "./log";
import type { EndpointUsage } from "../core/result";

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
  /**
   * Credits every process sharing `dbPath` may spend in one UTC month, counted in SQLite so a restart does not reset
   * it. Unlimited when absent; the count is kept either way.
   */
  readonly maxCreditsPerMonth?: number;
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
  /** Cancels the call while it waits for its turn. A call already sent is spent and runs to its end. */
  signal?: AbortSignal | undefined;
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
 * Opens the raw-response cache. Every response is stored by URL in one SQLite table. A stored 200 answers later
 * requests for the same URL without a network call. A stored 404 answers for `NOT_FOUND_TTL_MS`. Any other stored
 * error is kept for the record only.
 */
export function openClient(options: ClientOptions): CoinGeckoClient {
  const baseUrl = options.baseUrl ?? BASE_URL;
  const maxCredits = options.maxCredits ?? 250;
  const maxPerMonth = options.maxCreditsPerMonth ?? Number.POSITIVE_INFINITY;
  const minIntervalMs = options.minIntervalMs ?? 120;
  const send = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const redact = (text: string): string => text.split(options.apiKey).join("[redacted]");

  const db = new Database(options.dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  // The server and a script may hold the file at once; wait instead of failing.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (
      url        TEXT    PRIMARY KEY,
      fetched_at INTEGER NOT NULL,
      status     INTEGER NOT NULL,
      body       TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS credit_months (
      month   TEXT    PRIMARY KEY,
      credits INTEGER NOT NULL
    )
  `);
  const selectPage = db.prepare<PageRow, [string]>(
    "SELECT status, body, fetched_at FROM pages WHERE url = ?",
  );
  // An error never replaces a good page, but a newer error replaces an older one, so a cached 404 ages honestly.
  const upsertError = db.prepare(`
    INSERT INTO pages (url, fetched_at, status, body) VALUES (?, ?, ?, ?)
    ON CONFLICT (url) DO UPDATE SET
      fetched_at = excluded.fetched_at,
      status     = excluded.status,
      body       = excluded.body
    WHERE pages.status != 200
  `);
  const upsertOk = db.prepare(`
    INSERT INTO pages (url, fetched_at, status, body) VALUES (?, ?, ?, ?)
    ON CONFLICT (url) DO UPDATE SET
      fetched_at = excluded.fetched_at,
      status     = excluded.status,
      body       = excluded.body
  `);
  const openMonth = db.prepare("INSERT OR IGNORE INTO credit_months (month, credits) VALUES (?, 0)");
  // One statement checks and takes the credit, so processes sharing the file cannot both take the last one.
  const takeMonth = db.prepare("UPDATE credit_months SET credits = credits + 1 WHERE month = ? AND credits < ?");
  const giveMonth = db.prepare("UPDATE credit_months SET credits = credits - 1 WHERE month = ?");
  const month = () => new Date().toISOString().slice(0, 7);

  let credits = 0;
  /** Takes one credit before a network call, synchronously, so callers started together cannot all pass the caps. */
  function reserve(path: string): string {
    if (credits >= maxCredits) throw new BudgetError(maxCredits, `Credit budget of ${maxCredits} reached. No call was made for ${path}.`);
    const m = month();
    openMonth.run(m);
    if (takeMonth.run(m, maxPerMonth).changes === 0) {
      throw new BudgetError(maxPerMonth, `This month's CoinGecko budget of ${maxPerMonth.toLocaleString("en-US")} credits is spent. No call was made for ${path}.`);
    }
    credits++;
    return m;
  }
  function refund(m: string): void {
    credits--;
    giveMonth.run(m);
  }

  // One turn per call: every caller waits for the previous caller's interval, so concurrent callers cannot burst past
  // the plan's rate limit. A cancelled call passes its turn on without waiting.
  let turn: Promise<void> = Promise.resolve();
  function throttle(signal: AbortSignal | undefined): Promise<void> {
    const mine = turn.then(() => (signal?.aborted ? undefined : Bun.sleep(minIntervalMs)));
    turn = mine;
    return mine;
  }

  async function get(path: string, params: Query = {}, request: GetOptions = {}): Promise<Page> {
    const url = buildUrl(baseUrl, path, params);
    const hit = request.fresh ? null : selectPage.get(url);
    if (hit !== null) {
      const age = Date.now() - hit.fetched_at;
      const young = request.maxAgeMs === undefined || age <= request.maxAgeMs;
      // A 404 is billed, and a caller can ask for a made-up address again and again; ten minutes stops that.
      const fresh404 = hit.status === 404 && age <= NOT_FOUND_TTL_MS;
      if ((hit.status === 200 && young) || fresh404) {
        return { url, status: hit.status, body: parseBody(hit.body), cached: true, fetchedAt: hit.fetched_at, credits: 0 };
      }
    }

    for (let attempt = 0; ; attempt++) {
      if (request.signal?.aborted) throw cancelled(request.signal);
      const m = reserve(path);
      await throttle(request.signal);
      if (request.signal?.aborted) {
        refund(m);
        throw cancelled(request.signal);
      }
      const res = await send(url, { headers: { "x-cg-pro-api-key": options.apiKey } });
      const text = await res.text();
      const fetchedAt = Date.now();
      if (res.ok) upsertOk.run(url, fetchedAt, res.status, text);
      else upsertError.run(url, fetchedAt, res.status, text);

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

/** A cached 404 answers for this long before the address is asked about again. */
const NOT_FOUND_TTL_MS = 10 * 60_000;

/** The work that asked for the call was stopped before the call was made, so nothing was spent. */
export class CancelledError extends Error {}

function cancelled(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new CancelledError("The request was cancelled before CoinGecko was called.");
}

/** What the typed endpoints need from a client: one GET. A metered view and the process client both qualify. */
export type CoinGeckoGet = Pick<CoinGeckoClient, "get">;

export interface Meter extends CoinGeckoGet {
  /** Credits spent through this view. */
  readonly spent: number;
  /** Stops the work: calls not yet made throw instead. */
  abort(reason: Error): void;
  /** Records the time span (unix ms) covered by an endpoint, expanding any span already recorded. */
  cover(endpoint: string, from: number, to: number): void;
  /** CoinGecko endpoints called through this view, in first-seen order. */
  provenance(): readonly EndpointUsage[];
}

export interface MeterOptions {
  /** Aborting it stops the metered work, as when the client that asked for it disconnects. */
  readonly signal?: AbortSignal;
  /** Why a call past the budget is refused, for budgets that are not one request's, such as a client's hour. */
  readonly message?: string;
  /** The budget is a client's share, not the work's: a refusal is a rate limit the caller can wait out. */
  readonly rateLimit?: boolean;
}


/** Replaces pool, token and wallet addresses in a CoinGecko path with `{pool}` / `{token}` / `{wallet}` placeholders. */
export function endpointTemplate(path: string): string {
  return path
  .replace(/\/pools\/multi\/[^/]+/g, "/pools/multi/{pools}")
  .replace(/\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "/pools/{pool}")
    .replace(/\/tokens\/multi\/[^/]+/g, "/tokens/multi/{tokens}")
    .replace(/\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "/tokens/{token}")
    .replace(/\/wallets\/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "/wallets/{wallet}");
}
/**
 * A view of the client that counts the credits one piece of work spends and refuses calls past `budget`. The process
 * cap protects the plan; this keeps one run from eating what every other request needs. A credit is
 * taken before the call and given back when the cache answers, so calls started together cannot all pass the check.
 * Once one call is refused, every call still queued is cancelled.
 */
export function meter(client: CoinGeckoGet, budget: number, options: MeterOptions = {}): Meter {
  let spent = 0;
  const stop = new AbortController();
  const signals = options.signal === undefined ? [stop.signal] : [stop.signal, options.signal];
  const signal = AbortSignal.any(signals);
  const usage = new Map<string, { calls: number; cached: number; credits: number; from?: number; to?: number }>();
  return {
    async get(path, params, request = {}) {
      if (signal.aborted) throw cancelled(signal);
      if (spent >= budget) {
        const refused = new BudgetError(budget, options.message, options.rateLimit ?? false);
        stop.abort(refused);
        throw refused;
      }
      spent++;
      let page: Page;
      try {
        page = await client.get(path, params, { ...request, signal: request.signal === undefined ? signal : AbortSignal.any([signal, request.signal]) });
      } catch (error) {
        // Thrown before the network call, so the credit was never spent.
        spent--;
        throw error;
      }
      spent += page.credits - 1;
      const ep = endpointTemplate(path);
      const entry = usage.get(ep) ?? { calls: 0, cached: 0, credits: 0 };
      entry.calls++;
      if (page.cached) entry.cached++;
      entry.credits += page.credits;
      usage.set(ep, entry);
      return page;
    },
    get spent() {
      return spent;
    },
    abort(reason) {
      stop.abort(reason);
    },
    cover(endpoint, from, to) {
      const entry = usage.get(endpoint);
      if (entry === undefined) return;
      entry.from = entry.from === undefined ? from : Math.min(entry.from, from);
      entry.to = entry.to === undefined ? to : Math.max(entry.to, to);
    },
    provenance() {
      return [...usage.entries()].map(([endpoint, u]) => ({
        endpoint,
        calls: u.calls,
        cached: u.cached,
        credits: u.credits,
        ...(u.from === undefined ? {} : { from: u.from }),
        ...(u.to === undefined ? {} : { to: u.to }),
      }));
    },
  };
}

export class BudgetError extends Error {
  constructor(
    readonly budget: number,
    message = `This request reached its budget of ${budget.toLocaleString("en-US")} CoinGecko credits.`,
    /** A client's hourly share ran out, rather than the work's own budget or the plan's. */
    readonly rateLimited = false,
  ) {
    super(message);
  }
}
