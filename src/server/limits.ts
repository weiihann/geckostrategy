/**
 * What one client may ask of the server: a few runs at once, a share of CoinGecko credits an hour, and a pace of
 * Jupiter calls. Keyed by client IP and kept in memory: a restart forgets them, and the month's cap in the client's
 * SQLite is what survives it.
 */
import { meter, type CoinGeckoGet, type Meter } from "../ingest/client";

export interface LimitOptions {
  /** Runs, stress tests and MCP requests one client may have going at once. */
  readonly concurrent: number;
  /** CoinGecko credits one client's requests may spend in a clock hour. Cached pages cost nothing. */
  readonly creditsPerHour: number;
  /** Calls one client may make to /api/jupiter in a clock minute. */
  readonly jupiterPerMinute: number;
}

export const DEFAULT_LIMITS: LimitOptions = { concurrent: 2, creditsPerHour: 2_500, jupiterPerMinute: 60 };

export type Slot = { readonly ok: true; release(): void } | { readonly ok: false; readonly message: string };

export interface ClientLimits {
  /** Takes one of the client's slots for a run, a stress test or an MCP request, or says why not. */
  start(ip: string): Slot;
  /** The client's view of CoinGecko for this hour, refusing calls past its credits. */
  api(ip: string): Meter;
  /** Why the client may not spend more this hour, or null when it may. */
  spent(ip: string): string | null;
  /** The hour's check, then a slot: what a run, a stress test or an MCP run needs before it starts. */
  admit(ip: string): Slot;
  /** Counts one Jupiter call, and says why when it is one too many this minute. */
  jupiter(ip: string): string | null;
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Past this many clients, entries from earlier windows are dropped, so the maps never grow without bound. */
const PRUNE_AT = 10_000;

const n = (x: number) => x.toLocaleString("en-US");
const nextHour = (nowMs: number) => new Date((Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS).toISOString().slice(11, 16);

/** Drops entries of windows that have closed, once the map is large. */
function prune<T extends { readonly window: number }>(map: Map<string, T>, window: number): void {
  if (map.size < PRUNE_AT) return;
  for (const [key, entry] of map) if (entry.window !== window) map.delete(key);
}

export function clientLimits(api: CoinGeckoGet, options: LimitOptions, now: () => number): ClientLimits {
  const running = new Map<string, number>();
  const hours = new Map<string, { window: number; meter: Meter }>();
  const minutes = new Map<string, { window: number; calls: number }>();
  const hourMessage = () =>
    `This address has used its ${n(options.creditsPerHour)} CoinGecko credits for this hour. Stored runs still load; new ones can start again at ${nextHour(now())} UTC.`;

  function hourly(ip: string): Meter {
    const window = Math.floor(now() / HOUR_MS);
    const kept = hours.get(ip);
    if (kept !== undefined && kept.window === window) return kept.meter;
    prune(hours, window);
    const fresh = meter(api, options.creditsPerHour, { message: hourMessage(), rateLimit: true });
    hours.set(ip, { window, meter: fresh });
    return fresh;
  }

  return {
    start(ip) {
      const busy = running.get(ip) ?? 0;
      if (busy >= options.concurrent) {
        const going = busy === 1 ? "a run or stress test" : `${n(busy)} runs or stress tests`;
        return { ok: false, message: `This address already has ${going} going. Wait for one to finish, then try again.` };
      }
      running.set(ip, busy + 1);
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          const left = (running.get(ip) ?? 1) - 1;
          if (left === 0) running.delete(ip);
          else running.set(ip, left);
        },
      };
    },
    api: hourly,
    spent(ip) {
      return hourly(ip).spent >= options.creditsPerHour ? hourMessage() : null;
    },
    admit(ip) {
      if (hourly(ip).spent >= options.creditsPerHour) return { ok: false, message: hourMessage() };
      return this.start(ip);
    },
    jupiter(ip) {
      const window = Math.floor(now() / MINUTE_MS);
      const kept = minutes.get(ip);
      const calls = kept !== undefined && kept.window === window ? kept.calls + 1 : 1;
      if (kept === undefined || kept.window !== window) prune(minutes, window);
      minutes.set(ip, { window, calls });
      return calls > options.jupiterPerMinute ? `This address made more than ${n(options.jupiterPerMinute)} Jupiter calls this minute. Wait a minute, then try again.` : null;
    },
  };
}
