import type { ExitReason } from "../../src/core/types";

const SUBSCRIPT = "₀₁₂₃₄₅₆₇₈₉";

const dayTime = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const dayTimeLong = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

const sign = (x: number) => (x < 0 ? "−" : "+");

/** Signed percent, "+18.0%" or "−25.0%". */
export function pct(x: number, digits = 1): string {
  return `${sign(x)}${Math.abs(x).toFixed(digits)}%`;
}

/** A difference between two percentages, "+3.4 pts". */
export function pts(x: number, digits = 1): string {
  return `${sign(x)}${Math.abs(x).toFixed(digits)} pts`;
}

/** Signed SOL amount, "+0.3840". */
export function sol(x: number, digits = 4): string {
  return `${sign(x)}${Math.abs(x).toFixed(digits)}`;
}

/** Unsigned SOL amount, for sizes, fees and prices paid. */
export function amount(x: number, digits = 4): string {
  return Math.abs(x).toFixed(digits);
}

export function usdAmount(x: number): string {
  return usd.format(x);
}

/** "Nov 12, 14:03 UTC" */
export function utc(ts: number): string {
  return `${dayTime.format(ts)} UTC`;
}

/** "Nov 12, 2026, 14:03:10 UTC" */
export function utcLong(ts: number): string {
  return `${dayTimeLong.format(ts)} UTC`;
}

export function shortId(id: string): string {
  return id.length <= 10 ? id : `${id.slice(0, 4)}…${id.slice(-4)}`;
}

/** A ticker as is; anything longer is an address, so shorten it. */
export function tokenLabel(token: string): string {
  return token.length > 12 ? shortId(token) : token;
}

/**
 * SOL per token. Memecoin prices sit far below 0.0001, so they use the screener notation 0.0₄421 for
 * 0.0000421 instead of a row of zeros.
 */
export function price(x: number): string {
  if (x === 0) return "0";
  const abs = Math.abs(x);
  if (abs >= 0.01) return x.toFixed(4);
  if (abs >= 1e-4) return x.toFixed(6);
  const exponent = Math.floor(Math.log10(abs));
  let zeros = -exponent - 1;
  let digits = Math.round(abs * 10 ** (2 - exponent));
  if (digits === 1000) {
    digits = 100;
    zeros -= 1;
  }
  return `${x < 0 ? "−" : ""}0.0${SUBSCRIPT.charAt(zeros)}${String(digits).replace(/0+$/, "")}`;
}

export const EXIT_REASON: Record<ExitReason, string> = {
  take_profit: "take profit",
  stop: "stop",
  trailing_stop: "trailing stop",
  time_stop: "time stop",
  end_of_data: "end of data",
};
