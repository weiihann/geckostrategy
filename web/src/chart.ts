/** Shared chart geometry: width tracking, nice axis ticks, date ticks and path building. */
import { useEffect, useRef, useState, type RefObject } from "react";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const PADL = 44;
export const PADR = 16;

/** The element's width, updated on resize. 0 before the first measure. */
export function useWidth<T extends HTMLElement>(): readonly [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (e) setW(Math.floor(e.contentRect.width));
    });
    ro.observe(el);
    setW(Math.floor(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** 1, 2 or 5 times a power of ten, so axis labels read cleanly. */
export function niceStep(range: number, count: number): number {
  const raw = range / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const r = raw / mag;
  return (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * mag;
}

export function ticks(lo: number, hi: number, count: number): number[] {
  if (!(hi > lo)) return [lo];
  const step = niceStep(hi - lo, count);
  const start = Math.ceil(lo / step) * step;
  const out: number[] = [];
  for (let v = start; v <= hi + step * 1e-6; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** "Oct" on the first of a month, otherwise "18 Sep". */
export function dateTick(ts: number): string {
  const d = new Date(ts);
  return d.getUTCDate() === 1 ? (MONTHS[d.getUTCMonth()] ?? "") : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""}`;
}

export function dateLong(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}

/**
 * Baselines for level labels that never overlap. Each label sits `offset` below its line (negative is above), is
 * pushed down past the label before it, and flips above its line when that would leave the lane at `bottom`.
 */
export function labelBaselines(lineYs: readonly number[], offset: number, bottom: number): number[] {
  const GAP = 14;
  const order = lineYs.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const out = new Array<number>(lineYs.length);
  let prev = -Infinity;
  for (const { y, i } of order) {
    let at = Math.max(y + offset, prev + GAP);
    if (at > bottom) at = Math.max(prev + GAP, y - 5);
    out[i] = at;
    prev = at;
  }
  return out;
}

/** A path through the points up to `cut`, interpolated at `cut`, every `stride`-th point. */
export function slicePath(xs: ArrayLike<number>, ys: ArrayLike<number>, cut: number, stride: number, x: (ts: number) => number, y: (v: number) => number): string {
  const n = xs.length;
  if (n === 0) return "";
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (xs[mid]! <= cut) lo = mid;
    else hi = mid - 1;
  }
  let d = "";
  for (let i = 0; i <= lo; i += stride) d += `${i ? "L" : "M"}${x(xs[i]!).toFixed(1)} ${y(ys[i]!).toFixed(1)}`;
  if (lo < n - 1 && cut > xs[lo]!) {
    const f = (cut - xs[lo]!) / (xs[lo + 1]! - xs[lo]!);
    d += `L${x(cut).toFixed(1)} ${y(ys[lo]! + (ys[lo + 1]! - ys[lo]!) * f).toFixed(1)}`;
  } else if (lo % stride !== 0) {
    d += `L${x(xs[lo]!).toFixed(1)} ${y(ys[lo]!).toFixed(1)}`;
  }
  return d;
}

/** The series' value at `ts`, linear between points. 0 for an empty series. */
export function valueAt(xs: ArrayLike<number>, ys: ArrayLike<number>, ts: number): number {
  const n = xs.length;
  if (n === 0) return 0;
  if (ts <= xs[0]!) return ys[0]!;
  if (ts >= xs[n - 1]!) return ys[n - 1]!;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! <= ts) lo = mid;
    else hi = mid;
  }
  const f = (ts - xs[lo]!) / (xs[hi]! - xs[lo]!);
  return ys[lo]! + (ys[hi]! - ys[lo]!) * f;
}

/** The index of the last point at or before `ts`, or -1. */
export function indexAt(xs: ArrayLike<number>, ts: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  if (xs.length === 0 || ts < xs[0]!) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (xs[mid]! <= ts) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Candles as typed arrays, so a frame of the replay never allocates objects. */
export interface Series {
  readonly ts: Float64Array;
  readonly close: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
}

export function candleSeries(candles: ReadonlyArray<readonly [number, number, number, number, number, number]>): Series {
  const n = candles.length;
  const ts = new Float64Array(n);
  const close = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = candles[i]!;
    ts[i] = c[0] * 1000;
    close[i] = c[4];
    high[i] = c[2];
    low[i] = c[3];
  }
  return { ts, close, high, low };
}

export function pairSeries(points: ReadonlyArray<readonly [number, number]>): { readonly ts: Float64Array; readonly v: Float64Array } {
  const ts = new Float64Array(points.length);
  const v = new Float64Array(points.length);
  points.forEach((p, i) => { ts[i] = p[0]; v[i] = p[1]; });
  return { ts, v };
}
