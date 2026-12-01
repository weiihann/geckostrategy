import { compileExpr } from "./expr";
import { z } from "zod";

/**
 * Series an entry or eligibility expression may read. Every one is known at the close of the bar
 * that the expression is evaluated on. Values in SOL unless the name says otherwise.
 */
export const SERIES = {
  open: "Open price of the bar, SOL per token",
  high: "High price of the bar, SOL per token",
  low: "Low price of the bar, SOL per token",
  close: "Close price of the bar, SOL per token",
  volume: "Volume of the bar in SOL",
  volume_usd: "Volume of the bar in USD",
  age_bars: "Bars since the pool's first candle",
  buys: "Buy count in the bar",
  sells: "Sell count in the bar",
} as const;

/**
 * CoinGecko fields that exist only as today's snapshot. A backtest reads the past, so a spec that
 * used one would leak the present into history. The validator names this map when it refuses one.
 */
export const SNAPSHOT_ONLY: Record<string, string> = {
  gt_score: "GT score is a current CoinGecko snapshot, not a point-in-time series",
  market_cap_usd: "Market cap is a current snapshot",
  fdv_usd: "Fully diluted valuation is a current snapshot",
  reserve_in_usd: "Reserve in USD is a current snapshot. Use the pool's candles or trades instead",
  holder_count: "Holder count is a current snapshot",
  holders: "Holder distribution is a current snapshot",
  top_holders: "Top holders is a current snapshot",
  mint_authority: "Mint authority is a current snapshot",
  freeze_authority: "Freeze authority is a current snapshot",
  price_change_percentage: "Price change is a current snapshot. Compute it from close instead",
  transactions: "Transaction counts from the pool summary are current snapshots. Use buys and sells",
  megafilter: "Megafilter filters apply to the current state of a pool",
  checks: "Megafilter checks apply to the current state of a pool",
  liquidity: "Current liquidity is a snapshot",
  reserve: "Current reserve is a snapshot",
};

const pct = z.number().positive().max(100);
const bars = z.number().int().positive();

/** One take-profit tier: close `size_pct` of the position once price is `profit_pct` above entry. */
export const Tier = z.object({
  profit_pct: z.number().positive().describe("Gain over the entry price that triggers this tier, in percent"),
  size_pct: pct.describe("Share of the position to close at this tier, in percent of the position"),
});

const SpecObject = z.object({
  name: z.string().min(1).max(60).describe("Short name for the strategy"),
  universe: z.object({
    dex: z
      .array(z.enum(["pumpswap"]))
      .min(1)
      .describe("DEXes to include, as an array. Only pumpswap exists today"),
    created_after: z
      .union([z.iso.date(), z.iso.datetime()])
      .describe("First pool creation time to include: YYYY-MM-DD, or an ISO datetime such as 2026-12-02T14:00:00Z"),
    created_before: z
      .union([z.iso.date(), z.iso.datetime()])
      .describe("Pool creation time to stop at, exclusive. Same formats. At most 3 days after created_after"),
    eligibility: z
      .string()
      .min(1)
      .optional()
      .describe(`Expression evaluated on every closed bar. A pool can only be entered while it is true. Variables: ${Object.keys(SERIES).join(", ")}`),
  }),
  entry: z.object({
    bar: z.enum(["1m", "5m", "15m"]).default("1m").describe("Bar length the expressions are evaluated on"),
    expr: z
      .string()
      .min(1)
      .describe(`Entry signal, true to enter on the next bar. Variables: ${Object.keys(SERIES).join(", ")}. Operators: + - * / comparison and and or, functions: min, max, abs, log, sqrt, avg(close, n), maxv(close, n), minv(close, n), change(close, n)`),
    min_age_bars: bars.describe("Bars the pool must have existed before an entry can trigger"),
    latency_bars: bars.describe("Bars between the decision and the fill. 1 fills on the next bar. 0 and negative values are refused"),
  }),
  exits: z.object({
    take_profit: z
      .array(Tier)
      .min(1)
      .optional()
      .describe("Take-profit tiers in any order. Sizes add up to at most 100 percent. The rest rides until the stop, the trailing stop or the time stop"),
    stop_pct: z.number().positive().describe("Loss against the entry price that closes the position, in percent"),
    trailing_stop_pct: z
      .number()
      .positive()
      .optional()
      .describe("Drop from the highest close since entry that closes the position, in percent"),
    time_stop_bars: bars.describe("Bars after entry at which the position is closed whatever the price"),
  }),
  sizing: z.object({
    size_usd: z.number().positive().describe("USD to spend per entry. Converted to SOL at the bar's SOL price"),
    max_open: bars.describe("Positions open at the same time, at most"),
  }),
}).superRefine((spec, ctx) => {
  if (Date.parse(spec.universe.created_after) >= Date.parse(spec.universe.created_before)) {
    ctx.addIssue({
      code: "custom",
      path: ["universe", "created_before"],
      message: "created_before must be after created_after",
      input: spec,
    });
  }
  const tiers = spec.exits.take_profit ?? [];
  const total = tiers.reduce((sum, t) => sum + t.size_pct, 0);
  if (total > 100) {
    ctx.addIssue({
      code: "custom",
      path: ["exits", "take_profit"],
      message: `Take-profit sizes add up to ${total} percent. The sum must be at most 100`,
      input: spec,
    });
  }
  for (const [path, text] of [
    [["universe", "eligibility"], spec.universe.eligibility],
    [["entry", "expr"], spec.entry.expr],
  ] as const) {
    if (text === undefined) continue;
    const compiled = compileExpr(text);
    if (!compiled.ok) {
      ctx.addIssue({ code: "custom", path: [...path], message: compiled.error, input: text });
    }
  }
});
/** Agents write a bare "pumpswap" as often as ["pumpswap"]. The parser takes both. The JSON Schema shows the array. */
export const SpecSchema = z.preprocess((value) => {
  if (typeof value !== "object" || value === null || !("universe" in value)) return value;
  const universe = value.universe;
  if (typeof universe !== "object" || universe === null || !("dex" in universe) || typeof universe.dex !== "string") return value;
  return { ...value, universe: { ...universe, dex: [universe.dex] } };
}, SpecObject);

/** The canonical shape, for the published JSON Schema. */
export const SpecObjectSchema = SpecObject;

export type Spec = z.infer<typeof SpecSchema>;
export type TakeProfitTier = z.infer<typeof Tier>;
