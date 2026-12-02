import { z } from "zod";

/**
 * The orders one call of a script returns, parsed where they leave the sandbox. The sandbox is untrusted, so nothing
 * it returns is used before this parse.
 */

const level = z.union([z.number().positive().finite(), z.strictObject({ fromEntry: z.number().gt(-100).lte(100_000) })]);
const portion = z.union([z.number().gt(0).lte(1), z.literal("rest")]);
export const MAX_TAG = 40;
const tag = z.string().max(MAX_TAG).optional();
/** USD a buy spends. Without it the buy spends the run's size. */
const usd = z.number().positive().finite().optional();

export const OrderSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("buy"), usd, tag }),
  z.strictObject({ type: z.literal("sell"), portion, tag }),
  z.strictObject({ type: z.literal("buy_limit"), price: level, usd, tag }),
  z.strictObject({ type: z.literal("buy_stop"), price: level, usd, tag }),
  z.strictObject({ type: z.literal("buy_dip"), pct: z.number().positive().lt(100), high: z.number().positive().finite(), usd, tag }),
  z.strictObject({ type: z.literal("sell_limit"), price: level, portion, tag }),
  z.strictObject({ type: z.literal("sell_stop"), price: level, tag }),
  z.strictObject({ type: z.literal("trailing_stop"), pct: z.number().positive().lt(100), tag }),
]);

/** The most orders one call places. A script that loops placing orders fails instead of flooding the walk. */
export const MAX_ORDERS = 32;
export const StepSchema = z.array(OrderSchema).max(MAX_ORDERS);

export type Order = z.infer<typeof OrderSchema>;
export type Level = z.infer<typeof level>;
