import { z } from "zod";

/**
 * The strategy language. One Solana token, one entry rule, any number of exit rules.
 * The parser writes it, the engine runs it, and the web app renders it.
 */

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
   * At least one minute apart, Jupiter's shortest DCA interval. The server also caps how many buys one run makes.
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

/**
 * A strategy as a program: JavaScript a model wrote against the toolkit in src/script/toolkit.ts, for the prompts the
 * parser cannot read. `source` exports `default function onBar(t)` and may export `onFill(t)`. The token, size and
 * period sit outside the program, so the card can change them without rewriting it.
 */
export const ScriptSchema = z.strictObject({
  token: z.string().trim().min(1).max(64),
  source: z.string().min(1).max(16_000),
  /** What the program does, one plain sentence per line, written with it. The card shows these. */
  summary: z.array(z.string().trim().min(1).max(300)).min(1).max(12),
  /** Choices the prompt left open that the program made, such as a 14-bar RSI. */
  assumptions: z.array(z.string().trim().min(1).max(300)).max(12),
  size: SizeSchema,
  period: PeriodSchema,
  /** The bars `onBar` runs on. Hourly by default. Minute bars cost a call per 1,000 minutes, so see MINUTE_MAX_DAYS. */
  timeframe: z.enum(["hour", "minute"]).optional(),
});
export type Script = z.infer<typeof ScriptSchema>;

/** The longest period a minute program may cover, and the default period for one that names none. */
export const MINUTE_MAX_DAYS = 14;

/** What a run runs: a rule the parser read, or a program a model wrote. */
export const PlanSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rule"), strategy: StrategySchema }),
  z.strictObject({ kind: z.literal("script"), script: ScriptSchema }),
]);
export type Plan = z.infer<typeof PlanSchema>;

/** What the trader actually said. Null where they said nothing. An empty `exits` means no sell rule was given. */
export const DraftSchema = z.strictObject({
  token: z.string().trim().min(1).max(64).nullable(),
  entry: EntrySchema.nullable(),
  exits: z.array(ExitSchema).max(8),
  size: SizeSchema.nullable(),
  repeat: RepeatSchema.nullable(),
  period: PeriodSchema.nullable(),
});
export type Draft = z.infer<typeof DraftSchema>;

export const DEFAULT_SIZE: Size = { amount: 1000, currency: "USD" };
export const DEFAULT_REPEAT: Repeat = "once";
export const DEFAULT_PERIOD: Period = { type: "last_days", days: 90 };

/** A field the engine filled because the trader did not say it. The card marks each one. */
export type Defaulted = "size" | "repeat" | "period" | "exits";

export type Completion =
  | { readonly ok: true; readonly strategy: Strategy; readonly defaulted: readonly Defaulted[] }
  | { readonly ok: false; readonly missing: readonly ("token" | "entry")[] };

/** Turns a draft into a runnable strategy, or names what is still missing. */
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

/** Base64url JSON for a URL query parameter, such as the strategy and period of a run or preview. */
export function encodeParam(value: Strategy | Period | Size): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The inverse of `encodeParam`, validated by `schema`. Null for anything that does not decode to a valid value. */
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
