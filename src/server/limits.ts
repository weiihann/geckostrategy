/**
 * What one client may ask of the server: one run at a time, a share of CoinGecko credits an hour, and a few script
 * posts or Jupiter calls a minute. Keyed by client IP and kept in memory: a restart forgets them, and the month's
 * cap in the client's SQLite is what survives it.
 */
import { meter, type CoinGeckoGet, type Meter } from "../ingest/client";

export interface LimitOptions {
  /**
   * Runs one client may have going at once. A run takes one of two script runners that every visitor shares, and the
   * shipped programs need it for under half a second, so a second run from one address would only keep another
   * visitor waiting.
   */
  readonly concurrent: number;
  /** CoinGecko credits one client's requests may spend in a clock hour. Cached pages cost nothing. */
  readonly creditsPerHour: number;
  /** Scripts one client may post in a clock minute. The browser posts one before each script run. */
  readonly scriptPostsPerMinute: number;
  /** Calls one client may make to /api/jupiter in a clock minute. Placing one order makes about seven. */
  readonly jupiterPerMinute: number;
  /** Calls one client may make to /api/solana in a clock minute. Each spends mainnet RPC capacity, and a simulation more than a balance read. */
  readonly solanaPerMinute: number;
}

export const DEFAULT_LIMITS: LimitOptions = { concurrent: 1, creditsPerHour: 2_500, scriptPostsPerMinute: 30, jupiterPerMinute: 60, solanaPerMinute: 30 };

export type Slot = { readonly ok: true; release(): void } | { readonly ok: false; readonly message: string };

export interface ClientLimits {
  start(ip: string): Slot;
  /** The client's view of CoinGecko for this hour, refusing calls past its credits. */
  api(ip: string): Meter;
  /** Why the client may not spend more this hour, or null when it may. */
  spent(ip: string): string | null;
  /** The hour's check, then a slot: what a run needs before it starts. */
  admit(ip: string): Slot;
  /**
   * A slot for a Nearby values grid or a Similar tokens check: one per client for each, apart from the run slot. The
   * page loads a grid on its own after every result, and a trader may switch to the tokens while it loads, so the
   * two never wait on each other. One of each is what keeps a client from stacking checks on the shared runners.
   */
  admitCheck(ip: string, kind: CheckKind): Slot;
  /** Counts one script post toward the client's minute: why it may not post, or null when it may. */
  post(ip: string): string | null;
  /** Counts one Jupiter call toward the client's minute: why it may not call, or null when it may. */
  jupiter(ip: string): string | null;
  /** Counts one wallet check toward the client's minute: why it may not ask again, or null when it may. */
  solana(ip: string): string | null;
}

/** The two checks a result page runs beside its run. */
export type CheckKind = "grid" | "cohort";
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Past this many clients, entries from earlier windows are dropped, so the map never grows without bound. */
const PRUNE_AT = 10_000;

const n = (x: number) => x.toLocaleString("en-US");
/** The UTC clock time the window holding `nowMs` closes. */
const nextWindow = (nowMs: number, windowMs: number) => new Date((Math.floor(nowMs / windowMs) + 1) * windowMs).toISOString().slice(11, 16);

function prune<T extends { readonly window: number }>(map: Map<string, T>, window: number): void {
  if (map.size < PRUNE_AT) return;
  for (const [key, entry] of map) if (entry.window !== window) map.delete(key);
}

export function clientLimits(api: CoinGeckoGet, options: LimitOptions, now: () => number): ClientLimits {
  /** Counters and a release for one kind of slot per client. `message` says why a client may not take another. */
  const slotTaker = (max: number, message: (busy: number) => string) => {
    const held = new Map<string, number>();
    return (ip: string): Slot => {
      const busy = held.get(ip) ?? 0;
      if (busy >= max) return { ok: false, message: message(busy) };
      held.set(ip, busy + 1);
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          const left = (held.get(ip) ?? 1) - 1;
          if (left === 0) held.delete(ip);
          else held.set(ip, left);
        },
      };
    };
  };
  const takeRun = slotTaker(options.concurrent, (busy) => `This address already has ${busy === 1 ? "a run" : `${n(busy)} runs`} going. Wait for ${busy === 1 ? "it" : "one"} to finish, then try again.`);
  const takeCheck: Record<CheckKind, (ip: string) => Slot> = {
    grid: slotTaker(1, () => "This address already has a Nearby values grid going. Wait for it to finish, then try again."),
    cohort: slotTaker(1, () => "This address already has a Similar tokens check going. Wait for it to finish, then try again."),
  };
  const hours = new Map<string, { window: number; meter: Meter }>();
  const minutes = new Map<string, { window: number; posts: number; calls: number; solana: number }>();
  const hourMessage = () =>
    `This address has used its ${n(options.creditsPerHour)} CoinGecko credits for this hour. Stored runs still load; new ones can start again at ${nextWindow(now(), HOUR_MS)} UTC.`;

  function hourly(ip: string): Meter {
    const window = Math.floor(now() / HOUR_MS);
    const kept = hours.get(ip);
    if (kept !== undefined && kept.window === window) return kept.meter;
    prune(hours, window);
    const fresh = meter(api, options.creditsPerHour, { message: hourMessage(), rateLimit: true });
    hours.set(ip, { window, meter: fresh });
    return fresh;
  }

  /** The client's counters for the minute holding now, in a fresh entry when that minute changed. */
  function thisMinute(ip: string): { window: number; posts: number; calls: number; solana: number } {
    const window = Math.floor(now() / MINUTE_MS);
    const kept = minutes.get(ip);
    if (kept !== undefined && kept.window === window) return kept;
    if (kept === undefined) prune(minutes, window);
    const fresh = { window, posts: 0, calls: 0, solana: 0 };
    minutes.set(ip, fresh);
    return fresh;
  }

  return {
    start: takeRun,
    api: hourly,
    spent(ip) {
      return hourly(ip).spent >= options.creditsPerHour ? hourMessage() : null;
    },
    admit(ip) {
      if (hourly(ip).spent >= options.creditsPerHour) return { ok: false, message: hourMessage() };
      return takeRun(ip);
    },
    admitCheck(ip, kind) {
      return takeCheck[kind](ip);
    },
    post(ip) {
      const m = thisMinute(ip);
      if (m.posts >= options.scriptPostsPerMinute) {
        return `This address has posted ${n(options.scriptPostsPerMinute)} scripts this minute. It can post again at ${nextWindow(now(), MINUTE_MS)} UTC.`;
      }
      m.posts += 1;
      return null;
    },
    jupiter(ip) {
      const m = thisMinute(ip);
      if (m.calls >= options.jupiterPerMinute) {
        return `This address made more than ${n(options.jupiterPerMinute)} Jupiter calls this minute. It can call again at ${nextWindow(now(), MINUTE_MS)} UTC.`;
      }
      m.calls += 1;
      return null;
    },
    solana(ip) {
      const m = thisMinute(ip);
      if (m.solana >= options.solanaPerMinute) return "Too many wallet checks. Try again in a minute.";
      m.solana += 1;
      return null;
    },
  };
}
