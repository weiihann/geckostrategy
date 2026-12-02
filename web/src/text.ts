/** Number and date text for the web app. Prices reuse src/core/format so the card and the chart agree. */
import { priceText, usdAmount } from "../../src/core/format";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const MINUS = "\u2212";

const pad = (n: number) => String(n).padStart(2, "0");

/** "14 Sep" */
export function dayShort(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""}`;
}

/** "4 Sep 2026" */
export function dayYear(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}

/** "14:05 UTC" */
export function timeUtc(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "14 Sep, 14:05 UTC" */
export function stamp(ts: number): string {
  return `${dayShort(ts)}, ${timeUtc(ts)}`;
}

export function usd(x: number): string {
  return x < 0 ? `${MINUS}${usdAmount(-x)}` : usdAmount(x);
}

export function signedUsd(x: number): string {
  return `${x < 0 ? MINUS : "+"}${usdAmount(Math.abs(x))}`;
}

export function int(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/**
 * A price for a label, axis, marker or fill. A level the trader typed keeps its own decimals, two at least, so $0.10
 * never reads $0.1. A market price gets four decimals under $1, three under $100 and two above, and sub-cent prices
 * use the screener notation from src/core/format.
 */
export function dollars(x: number): string {
  const abs = Math.abs(x);
  if (abs < 0.01) return `$${priceText(x)}`;
  for (let d = 2; d <= 4; d++) {
    if (Math.abs(Number(x.toFixed(d)) - x) < 1e-9) return `$${x.toFixed(d)}`;
  }
  return `$${x.toFixed(abs >= 100 ? 2 : abs >= 1 ? 3 : 4)}`;
}

/** Whole days in a span, for "18 of 90 days". */
export function days(ms: number): number {
  return Math.round(ms / 86_400_000);
}

/** "18 days", "6 hours", "3 months", rounded, never "1 days". */
export function duration(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 48) return `${Math.max(1, Math.round(hours))} hour${Math.round(hours) === 1 ? "" : "s"}`;
  const d = Math.round(hours / 24);
  if (d < 60) return `${d} day${d === 1 ? "" : "s"}`;
  const m = Math.round(d / 30);
  return `${m} month${m === 1 ? "" : "s"}`;
}

export function plural(n: number, word: string): string {
  return `${int(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** "25%" from a fraction, 0 when the base is 0. */
export function share(n: number, base: number): string {
  return `${Math.round(base > 0 ? (n / base) * 100 : 0)}%`;
}
