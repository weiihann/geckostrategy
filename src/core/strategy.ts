import { z } from "zod";

/**
 * How a level fires.
 * - `touch`: the first time the price reaches the level from either side. For an entry the side comes from the
 *   price at the period start. For an exit it comes from the entry price, so a level above the entry is a take
 *   profit and a level below it is a stop.
 * - `<=` and `>=`: whenever the condition holds, including at the first candle of the period.
 */
export const LevelOpSchema = z.enum(["<=", ">=", "touch"]);

const usd = z.number().positive();
const hours = z.number().positive().max(24 * 730);
const belowHundred = z.number().positive().lt(100);

/** How much an exit sells. A number is a fraction of everything bought into the position. `rest` is all still held. */
export const PortionSchema = z.union([z.number().gt(0).lte(1), z.literal("rest")]);

export const EntrySchema = z.discriminatedUnion("type", [
  /**
   * Buy when the first candle of the period closes, at its close. With a `since_launch` period that is the pool's
   * first candle, whose open is often a seed trade no one could buy at.
   */
  z.strictObject({ type: z.literal("at_start") }),
  z.strictObject({ type: z.literal("price"), op: LevelOpSchema, usd }),
  /** Converted to a price through the token's circulating supply, or total supply when circulating is unknown. */
  z.strictObject({ type: z.literal("market_cap"), op: LevelOpSchema, usd }),
  /** The price falls `pct` percent below the highest high of the trailing `lookback_hours`. */
  z.strictObject({ type: z.literal("drop_from_high"), pct: belowHundred, lookback_hours: hours }),
  /** The price rises `pct` percent above the lowest low of the trailing `within_hours`. */
  z.strictObject({ type: z.literal("rise_within"), pct: z.number().positive().max(100_000), within_hours: hours }),
  /**
   * Buy `size` every `every_hours` from the period start, whatever the position holds. `repeat` does not apply.
   * At least one minute apart, Jupiter's shortest DCA interval.
   */
  z.strictObject({ type: z.literal("schedule"), every_hours: z.number().min(1 / 60).max(24 * 730) }),
]);

export const ExitSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("price"), op: LevelOpSchema, usd, portion: PortionSchema }),
  z.strictObject({ type: z.literal("market_cap"), op: LevelOpSchema, usd, portion: PortionSchema }),
  /** Up `pct` percent on the average entry price. 2x is 100. */
  z.strictObject({ type: z.literal("gain_pct"), pct: z.number().positive().max(100_000), portion: PortionSchema }),
  /** Down `pct` percent on the average entry price. Sells everything still held. */
  z.strictObject({ type: z.literal("loss_pct"), pct: belowHundred }),
  /** Down `pct` percent from the highest price since the first buy of the position. Sells everything still held. */
  z.strictObject({ type: z.literal("trailing_pct"), pct: belowHundred }),
  /** `hours` after the first buy of the position. Sells everything still held. */
  z.strictObject({ type: z.literal("after_hours"), hours }),
]);

export const PeriodSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("last_days"), days: z.number().int().positive().max(730) }),
  /** Whole UTC days, both ends included. */
  z.strictObject({ type: z.literal("range"), from: z.iso.date(), to: z.iso.date() }),
  z.strictObject({ type: z.literal("since_launch") }),
]);

/** Spent on each buy. SOL converts to USD at the SOL price of the fill's minute. */
export const SizeSchema = z.strictObject({ amount: z.number().positive(), currency: z.enum(["USD", "SOL"]) });

/** `once` ends the run when the first position is fully sold. `every_time` arms the entry again after each full exit. */
export const RepeatSchema = z.enum(["once", "every_time"]);

/**
 * The most scheduled buys, and the most buys and sells of any rule, one run makes. The engine stops there with a note,
 * because the demo runs in a browser tab, and the parser asks before a run that would pass the schedule cap.
 */
export const MAX_SCHEDULED_BUYS = 1_000;
export const MAX_INTENTS = 2_000;

/**
 * The most hourly bars a template's indicator spans: 30 days, the hourly history a program sees before its period, so
 * every indicator is warm at the first bar.
 */
export const MAX_SIGNAL_BARS = 720;
const barCount = z.number().int().min(1).max(MAX_SIGNAL_BARS);

/** A moving average of hourly closes. */
export const AverageSchema = z.strictObject({ kind: z.enum(["sma", "ema"]), length: barCount });
export const SideSchema = z.enum(["above", "below"]);
/** `cross` fires on the bar that crosses to `side`. `state` fires on every bar that is on `side`. */
export const TriggerSchema = z.enum(["cross", "state"]);

/**
 * An indicator idea a template turns into a program. Each reads closed hourly bars. A signal that buys fires a buy at
 * the next open, or rests a buy at its band. The same signals can sell.
 */
export const SignalSchema = z.discriminatedUnion("type", [
  /** Wilder's RSI of `length` closes against `level`. */
  z.strictObject({ type: z.literal("rsi"), length: barCount, level: z.number().gt(0).lt(100), side: SideSchema, trigger: TriggerSchema }),
  z.strictObject({ type: z.literal("ma_cross"), fast: AverageSchema, slow: AverageSchema, side: SideSchema, trigger: TriggerSchema }),
  z.strictObject({ type: z.literal("price_ma"), average: AverageSchema, side: SideSchema, trigger: TriggerSchema }),
  /** The price touching a Bollinger band: the `length` SMA, `mult` standard deviations of the closes away. */
  z.strictObject({ type: z.literal("bollinger"), length: barCount.min(2), mult: z.number().positive().max(10), band: z.enum(["lower", "middle", "upper"]) }),
  /** The MACD line, the `fast` EMA less the `slow` one, crossing its `signal_length` EMA. */
  z.strictObject({ type: z.literal("macd"), fast: barCount, slow: barCount, signal_length: barCount, side: SideSchema }),
  /** A bar's volume over `mult` times the average of the `length` bars before it. */
  z.strictObject({ type: z.literal("volume"), mult: z.number().gt(1).max(1000), length: barCount }),
  /** `count` green or red bars in a row. A green bar closed above its open. */
  z.strictObject({ type: z.literal("streak"), color: z.enum(["green", "red"]), count: z.number().int().min(1).max(48) }),
]);

/** Parameters of a program the parser builds with no model. Its source is generated from them. */
export const TemplateSchema = z.strictObject({
  signal: SignalSchema,
  signal_exits: z.array(SignalSchema).max(4),
  exits: z.array(ExitSchema).max(8),
  repeat: RepeatSchema,
});

/**
 * A complete strategy. Exits fire at most once per position, the first to trigger wins, and when several land in
 * the same finest candle the engine takes the stop. A position still held at the period end is valued at what selling
 * it at the last close would return, after fee and impact.
 */
export const StrategySchema = z.strictObject({
  /** The token as the trader named it: a symbol, a name, or a mint address. The run request pins the pool. */
  token: z.string().trim().min(1).max(64),
  entry: EntrySchema,
  exits: z.array(ExitSchema).max(8),
  size: SizeSchema,
  repeat: RepeatSchema,
  period: PeriodSchema,
});

export type LevelOp = z.infer<typeof LevelOpSchema>;
export type Portion = z.infer<typeof PortionSchema>;
export type Entry = z.infer<typeof EntrySchema>;
export type Exit = z.infer<typeof ExitSchema>;
export type Period = z.infer<typeof PeriodSchema>;
export type Size = z.infer<typeof SizeSchema>;
export type Repeat = z.infer<typeof RepeatSchema>;
export type Strategy = z.infer<typeof StrategySchema>;
export type Average = z.infer<typeof AverageSchema>;
export type Side = z.infer<typeof SideSchema>;
export type Signal = z.infer<typeof SignalSchema>;
export type Template = z.infer<typeof TemplateSchema>;

export const TEMPLATE_REPEAT: Repeat = "every_time";

export const oppositeSide = (side: Side): Side => (side === "above" ? "below" : "above");

/** The sell a signal implies when the sentence gives none. */
export function defaultExit(signal: Signal): Signal | null {
  switch (signal.type) {
    case "rsi": return { ...signal, level: 100 - signal.level, side: signal.level < 50 ? "above" : "below", trigger: "state" };
    case "ma_cross": return { ...signal, side: oppositeSide(signal.side), trigger: "cross" };
    case "price_ma": return { ...signal, side: oppositeSide(signal.side) };
    case "macd": return { ...signal, side: oppositeSide(signal.side) };
    case "bollinger": return { ...signal, band: signal.band === "middle" ? "upper" : "middle" };
    case "volume": case "streak": return null;
  }
}

/**
 * A strategy as a program against the toolkit in src/script/toolkit.ts. `source` exports `default function onBar(t)`
 * and may export `onFill(t)`. The token, size and period sit outside the program, so the card can change them
 * without rewriting it.
 */
export const ScriptSchema = z.strictObject({
  token: z.string().trim().min(1).max(64),
  source: z.string().min(1).max(16_000),
  /** What the program does, one plain sentence per line. */
  summary: z.array(z.string().trim().min(1).max(300)).min(1).max(12),
  /** Choices the prompt left open that the program made, such as a 14-bar RSI. */
  assumptions: z.array(z.string().trim().min(1).max(300)).max(12),
  size: SizeSchema,
  period: PeriodSchema,
  /** The bars `onBar` runs on. Hourly by default. Minute bars cost a call per 1,000 minutes, so see MINUTE_MAX_DAYS. */
  timeframe: z.enum(["hour", "minute"]).optional(),
  /** The parameters a program built from the sentence came from. A model's program has none. */
  template: TemplateSchema.optional(),
  /** Set on a program the trader wrote in the code editor. Absent when an AI agent posted it or the lab prepared it. */
  author: z.literal("trader").optional(),
});
export type Script = z.infer<typeof ScriptSchema>;

/** The longest period a minute program may cover, and the default period for one that names none. */
export const MINUTE_MAX_DAYS = 14;

const base58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

/** The widest copy window: CoinGecko answers a wallet's trades over at most 30 days. */
export const COPY_MAX_DAYS = 30;

/** Whole UTC days, both ends included, at most `COPY_MAX_DAYS` of them. */
export const CopyWindowSchema = z
  .strictObject({ from: z.iso.date(), to: z.iso.date() })
  .refine((w) => {
    const days = (Date.parse(w.to) - Date.parse(w.from)) / 86_400_000 + 1;
    return days >= 1 && days <= COPY_MAX_DAYS;
  }, `A copy window runs from one day to ${COPY_MAX_DAYS} days, oldest first.`);
export type CopyWindow = z.infer<typeof CopyWindowSchema>;

/** What a copy link carries: the wallet, the window and the copied token's mint. */
export const CopyAskSchema = z.strictObject({ wallet: base58, window: CopyWindowSchema, token: base58 });
export type CopyAsk = z.infer<typeof CopyAskSchema>;

/** One swap of the wallet, as the copy repeats it. A buy spends this share of the cash, a sell this share of the position. */
export const CopyActionSchema = z.strictObject({
  /** Unix ms of the wallet's swap. */
  ts: z.number().int().nonnegative(),
  side: z.enum(["buy", "sell"]),
  /** All cash or the whole position in this version. */
  shareOfCashOrPosition: z.literal(1),
});
export type CopyAction = z.infer<typeof CopyActionSchema>;

/** What reading the wallet found for the copied token. */
export const CopyReadSchema = z.strictObject({
  /** Swaps of the token against SOL, USDC or USDT. Each became an action. */
  copied: z.number().int().nonnegative(),
  /** Swaps of the token against another token. */
  skippedPairs: z.number().int().nonnegative(),
  /** Swaps of the token on the pump.fun bonding curve, which has no candles to fill on. */
  skippedCurve: z.number().int().nonnegative(),
  /** Unix ms of the first and last swap of any token read. Null when the window held none. */
  first: z.number().nullable(),
  last: z.number().nullable(),
  /** The call cap stopped the read, so swaps after `last` were left out. */
  cut: z.boolean(),
});
export type CopyRead = z.infer<typeof CopyReadSchema>;

/** The most actions one copy carries. A wallet that swaps more in a window is cut by the read cap first. */
export const MAX_COPY_ACTIONS = 4_000;

export const CopyPlanSchema = CopyAskSchema.extend({
  read: CopyReadSchema,
  actions: z.array(CopyActionSchema).max(MAX_COPY_ACTIONS),
});
export type CopyPlan = z.infer<typeof CopyPlanSchema>;

/** The cash a copy starts with. */
export const COPY_CASH: Size = { amount: 1000, currency: "USD" };

/** Why a wallet has no copy: nothing it swapped in the window is a token a copy can follow. */
export const NOTHING_TO_COPY = "This wallet's swaps in the window were between SOL, stablecoins or other tokens GeckoStrategy can't price. Nothing to copy.";

export const PlanSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rule"), strategy: StrategySchema }),
  z.strictObject({ kind: z.literal("script"), script: ScriptSchema }),
  z.strictObject({ kind: z.literal("copy"), copy: CopyPlanSchema }),
]);
export type Plan = z.infer<typeof PlanSchema>;

/** The token a plan names, its size and its period. A copy names its token by mint and runs over its window. */
export function planBasics(plan: Plan): { readonly token: string; readonly size: Size; readonly period: Period } {
  switch (plan.kind) {
    case "rule": return plan.strategy;
    case "script": return plan.script;
    case "copy": return { token: plan.copy.token, size: COPY_CASH, period: { type: "range", from: plan.copy.window.from, to: plan.copy.window.to } };
  }
}

/** A copy's share address, `/?wallet=<address>&from=<day>&to=<day>&token=<mint>`. Opening it runs the copy again, or loads it when stored. */
export function copyLink(ask: CopyAsk): string {
  return `/?${new URLSearchParams({ wallet: ask.wallet, from: ask.window.from, to: ask.window.to, token: ask.token }).toString()}`;
}

/** The copy a query string names, or null when it names none or names it wrongly. */
export function readCopyLink(search: string): CopyAsk | null {
  const params = new URLSearchParams(search);
  if (!params.has("wallet")) return null;
  const ask = CopyAskSchema.safeParse({ wallet: params.get("wallet"), window: { from: params.get("from"), to: params.get("to") }, token: params.get("token") });
  return ask.success ? ask.data : null;
}

const draftFields = {
  token: z.string().trim().min(1).max(64).nullable(),
  exits: z.array(ExitSchema).max(8),
  signal_exits: z.array(SignalSchema).max(4),
  size: SizeSchema.nullable(),
  repeat: RepeatSchema.nullable(),
  period: PeriodSchema.nullable(),
};

/**
 * What the trader actually said. Null where they said nothing. An empty `exits` means no sell rule was given. An
 * indicator idea sets `signal` instead of `entry`, and its indicator sells go in `signal_exits`.
 */
export const DraftSchema = z.union([
  z.strictObject({ ...draftFields, entry: EntrySchema.nullable(), signal: z.null() }),
  z.strictObject({ ...draftFields, entry: z.null(), signal: SignalSchema }),
]);
export type Draft = z.infer<typeof DraftSchema>;

export const DEFAULT_SIZE: Size = { amount: 1000, currency: "USD" };
export const DEFAULT_REPEAT: Repeat = "once";
export const DEFAULT_PERIOD: Period = { type: "last_days", days: 90 };

/** A field `complete` filled because the trader did not say it. */
export type Defaulted = "size" | "repeat" | "period" | "exits";

export type Completion =
  | { readonly ok: true; readonly strategy: Strategy; readonly defaulted: readonly Defaulted[] }
  | { readonly ok: false; readonly missing: readonly ("token" | "entry")[] };

export function complete(draft: Draft): Completion {
  const missing: ("token" | "entry")[] = [];
  if (draft.token === null) missing.push("token");
  if (draft.entry === null) missing.push("entry");
  if (draft.token === null || draft.entry === null) return { ok: false, missing };
  const defaulted: Defaulted[] = [];
  if (draft.size === null) defaulted.push("size");
  if (draft.repeat === null && draft.entry.type !== "schedule") defaulted.push("repeat");
  if (draft.period === null) defaulted.push("period");
  if (draft.exits.length === 0) defaulted.push("exits");
  return {
    ok: true,
    defaulted,
    strategy: {
      token: draft.token,
      entry: draft.entry,
      exits: draft.exits,
      size: draft.size ?? DEFAULT_SIZE,
      repeat: draft.repeat ?? DEFAULT_REPEAT,
      period: draft.period ?? DEFAULT_PERIOD,
    },
  };
}

export function encodeParam(value: Strategy | Period | Size): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeParam<T>(encoded: string, schema: z.ZodType<T>): T | null {
  try {
    const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
    const json = new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    const parsed = schema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
