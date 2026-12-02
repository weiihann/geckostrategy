import type { Candle } from "../core/result";
import type { Size, Strategy } from "../core/strategy";
import { ledger } from "../engine";
import type { Intent, Ledger, Market, QuoteFn, Timeline, Zoom, ZoomRequest } from "../engine/api";
import { scriptTimeline } from "./adapter";
import { limitsFrom, loadQuickJS, openSandbox } from "./sandbox";

/** What both paths price from: the market without zoom, the quote, the SOL price, the supply. */
export interface Priced {
  readonly base: Omit<Market, "zoom">;
  readonly quote: QuoteFn;
  readonly solUsd: (tsMs: number) => number;
  /** Tokens behind a market cap, as the engine reads `market.supply`. */
  readonly supply: number | null;
  /** Finer candles for one request. The demo has none and answers empty, so the hour decides. */
  readonly zoomFor: (request: ZoomRequest) => readonly Candle[];
}

export interface Run {
  readonly intents: readonly Intent[];
  readonly books: Ledger;
  /** Timeline passes, one more than the zoom rounds. */
  readonly passes: number;
  readonly ms: number;
}

/** The server's zoom loop, synchronous: call `decide` until it answers `done`, adding each hour it asks for. */
function settle(decide: (market: Market) => Timeline, p: Priced): { intents: readonly Intent[]; market: Market; passes: number } {
  const zoom = new Map<number, Zoom>();
  const market: Market = { ...p.base, zoom };
  let answer = decide(market);
  let passes = 1;
  while (answer.kind === "zoom") {
    const fresh = answer.requests.filter((r) => (r.timing === "minute" ? zoom.get(r.hour)?.minute : zoom.get(r.hour)?.second) == null);
    if (fresh.length === 0) throw new Error("The walk asked again for candles it already has.");
    for (const r of fresh) {
      const had = zoom.get(r.hour);
      const candles = p.zoomFor(r);
      zoom.set(r.hour, r.timing === "minute" ? { minute: candles, second: had?.second ?? null } : { minute: had?.minute ?? [], second: candles });
    }
    answer = decide(market);
    passes++;
  }
  return { intents: answer.intents, market, passes };
}

/** The ledger reads only the size of a strategy, so a script's run hands it one that holds just that. */
const sized = (size: Size): Strategy => ({ token: "script", entry: { type: "at_start" }, exits: [], size, repeat: "once", period: { type: "since_launch" } });

export function runStrategy(strategy: Strategy, p: Priced, timeline: (s: Strategy, m: Market) => Timeline): Run {
  const t0 = performance.now();
  const s = settle((m) => timeline(strategy, m), p);
  const books = ledger(strategy, s.intents, s.market, p.quote, p.solUsd);
  return { intents: s.intents, books, passes: s.passes, ms: performance.now() - t0 };
}

/** Runs a compiled script with a time budget for the whole run, every replay included. */
export async function runScript(js: string, size: Size, p: Priced, budgetMs?: number): Promise<Run> {
  const qjs = await loadQuickJS();
  const t0 = performance.now();
  const limits = limitsFrom(Date.now(), budgetMs);
  const s = settle((m) => scriptTimeline(() => openSandbox(qjs, js, p.supply, limits), m), p);
  const books = ledger(sized(size), s.intents, s.market, p.quote, p.solUsd);
  return { intents: s.intents, books, passes: s.passes, ms: performance.now() - t0 };
}
