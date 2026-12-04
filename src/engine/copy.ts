import { utc } from "../core/format";
import type { Note } from "../core/result";
import type { CopyAction } from "../core/strategy";
import type { Intent, Market, Timeline } from "./api";
import { STILL_HOLDING } from "./notes";

const HOUR = 3_600;
const MINUTE = 60;

/**
 * A wallet's swaps as a timeline. A copy can't fill at the wallet's own price: each swap fills at the open of the first
 * bar that starts after it, the next hour's on hourly bars and the next minute's when the run loaded minute bars. The
 * copier looks at the wallet once per bar, so when several swaps land before the same open, the last one says whether
 * to hold. A copy starts flat, buys with all its cash and sells the whole position. Pure; it never asks for zoom.
 */
export function copyTimeline(actions: readonly CopyAction[], market: Market): Extract<Timeline, { kind: "done" }> {
  const minutes = market.minutes ?? null;
  const byMinute = minutes !== null && minutes.length > 0;
  const width = byMinute ? MINUTE : HOUR;
  const bars = (byMinute ? minutes : market.hourly).filter((c) => c[0] >= market.from && c[0] < market.to);

  /** The last swap before each bar's open, keyed by bar index in time order. */
  const last = new Map<number, CopyAction>();
  /** Swaps that share a bar with a later one, so only the later one says whether to hold. */
  let merged = 0;
  /** Swaps that repeat the side the copy is already on: a buy while holding, or a sell while flat. */
  let repeated = 0;
  let late = 0;
  let i = 0;
  for (const action of [...actions].sort((a, b) => a.ts - b.ts)) {
    const t = action.ts / 1000;
    if (t < market.from) continue;
    const fill = Math.floor(t / width) * width + width;
    while (i < bars.length && bars[i]![0] < fill) i++;
    if (i >= bars.length) {
      late++;
      continue;
    }
    if (last.has(i)) merged++;
    last.set(i, action);
  }

  const intents: Intent[] = [];
  let holding = false;
  let position = 0;
  for (const [index, action] of last) {
    const bar = bars[index]!;
    const shared = {
      ts: bar[0] * 1000,
      reason: "copy" as const,
      marketPrice: bar[1],
      timing: byMinute ? ("minute" as const) : ("hour" as const),
      gap: false,
      ambiguous: false,
      atOpen: true,
    };
    if (action.side === "buy" && !holding) {
      holding = true;
      position++;
      intents.push({ ...shared, position, side: "buy", text: `The wallet bought at ${utc(action.ts)}`, portion: null, reinvest: true });
    } else if (action.side === "sell" && holding) {
      holding = false;
      intents.push({ ...shared, position, side: "sell", text: `The wallet sold at ${utc(action.ts)}`, portion: "rest" });
    } else {
      repeated++;
    }
  }
  const notes: Note[] = [];
  const first = [...last.values()][0];
  if (first?.side === "sell") {
    notes.push({ level: "info", code: "copy_flat_start", text: "A copy starts flat, so a token the wallet already held is only bought at its next purchase." });
  }
  const unfilled = [
    merged === 0 ? "" : `${merged === 1 ? "one swap" : `${merged} swaps`} landed in the same ${byMinute ? "minute" : "hour"} as a later one`,
    repeated === 0 ? "" : `${repeated === 1 ? "one swap" : `${repeated} swaps`} repeated the side the copy was already on`,
  ].filter(Boolean);
  if (unfilled.length > 0) {
    const n = merged + repeated;
    const reasons = unfilled.join(" and ");
    notes.push({ level: "info", code: "copy_unfilled", text: `${reasons[0]!.toUpperCase()}${reasons.slice(1)}, so ${n === 1 ? "its copy" : "their copies"} never filled.` });
  }
  if (late > 0) {
    notes.push({
      level: "info",
      code: "copy_late",
      text: `${late === 1 ? "One swap" : `${late} swaps`} came after the period's last open, so ${late === 1 ? "its copy" : "their copies"} never filled.`,
    });
  }
  if (holding) notes.push(STILL_HOLDING);
  return { kind: "done", intents, notes };
}
