/**
 * The demo bundle on disk, written by scripts/demo-data.ts, parsed here with zod where each file loads.
 * Candle files are one chunk per token so a run loads only the token it needs.
 */
import { z } from "zod";
import type { PoolInfo, TokenCandidate, TokenInfo } from "../../../../src/core/result";
import type { Candle } from "../../../../src/core/result";
import type { PoolDepth } from "../../../../src/engine";
import { candleFiles } from "./files";

const num = z.number();
const nullableNum = num.nullable();

const SupplySchema = z.object({ circulating: nullableNum, total: nullableNum });
type Supply = z.infer<typeof SupplySchema>;

const PoolSchema: z.ZodType<PoolInfo> = z.object({
  address: z.string(),
  name: z.string(),
  dex: z.string(),
  liquidityUsd: nullableNum,
  feeBps: nullableNum,
  createdAt: nullableNum,
});

/** Every bundled candidate carries a supply, so a market-cap level can be drawn as a price before a run. */
const CandidateSchema: z.ZodType<TokenCandidate & { supply: Supply }> = z.object({
  address: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  priceUsd: nullableNum,
  supply: SupplySchema,
  pool: PoolSchema,
});

const TokenInfoSchema: z.ZodType<TokenInfo> = z.object({
  address: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  priceUsd: nullableNum,
  marketCapUsd: nullableNum,
  supply: SupplySchema,
  pool: PoolSchema,
});

/** `[hours after t0, open, high, low, close, volume]`, prices already divided by `scale`. */
const PackedCandleSchema = z.tuple([num.int().nonnegative(), num, num, num, num, num]);

const CandleFileSchema = z.object({ t0: num.int(), scale: num.positive(), candles: z.array(PackedCandleSchema) });
export type CandleFile = z.infer<typeof CandleFileSchema>;

/** A depth fitted from the pool's own trades after launch, read into the engine's shape so it prices as it is. */
const DepthSchema: z.ZodType<PoolDepth> = z
  .union([
    z.object({ trades: num, depthUsd: num.positive(), refused: z.null() }),
    z.object({ trades: num, depthUsd: z.null(), refused: z.string() }),
  ])
  .transform((d): PoolDepth => (d.depthUsd === null ? { ok: false, reason: d.refused } : { ok: true, depthUsd: d.depthUsd, trades: d.trades }));

const TokenFileSchema = z.object({ id: z.string(), info: TokenInfoSchema, noise: z.array(CandidateSchema), depth: DepthSchema.optional() });
export type BundledToken = z.infer<typeof TokenFileSchema>;
export type BundledCandidate = z.infer<typeof CandidateSchema>;

const TokensFileSchema = z.array(TokenFileSchema);

const StressPoolSchema = CandleFileSchema.extend({
  pool: z.string(),
  token: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  dex: z.string(),
  createdAt: num,
  depth: DepthSchema,
  endLiquidityUsd: nullableNum,
  supply: SupplySchema,
  dead: z.boolean(),
});
export type StressPool = z.infer<typeof StressPoolSchema>;

const StressFileSchema = z.object({ from: num, to: num, pools: z.array(StressPoolSchema) });
export type StressFile = z.infer<typeof StressFileSchema>;

const ManifestSchema = z.object({
  fetchedAt: z.string(),
  asOf: num,
  historyDays: num,
  tokens: z.array(z.object({ id: z.string(), symbol: z.string() })),
  sol: z.string(),
  stress: z.object({
    file: z.string(),
    from: num,
    to: num,
    recorded: num,
    pools: num,
    dead: num,
    deadHours: num,
    endLiquidityAt: num,
    selection: z.string(),
  }),
  credits: num,
});
export type Manifest = z.infer<typeof ManifestSchema>;

/** Parses on first use and keeps the promise, so the second run of a token costs nothing. */
function lazy<T>(schema: z.ZodType<T>, load: () => Promise<unknown>): () => Promise<T> {
  let promise: Promise<T> | null = null;
  return () => {
    promise ??= load().then((raw) => schema.parse(raw));
    return promise;
  };
}

const candleCache = new Map<string, Promise<CandleFile>>();

export const bundle = {
  manifest: lazy(ManifestSchema, async () => (await import("./data/manifest.json")).default),
  tokens: lazy(TokensFileSchema, async () => (await import("./data/tokens.json")).default),
  stress: lazy(StressFileSchema, async () => (await import("./data/stress.json")).default),
  candles(id: string): Promise<CandleFile> {
    const load = candleFiles[id];
    if (!load) throw new Error(`No candle file named ${id} in the bundle`);
    let promise = candleCache.get(id);
    if (!promise) {
      promise = load().then((raw) => CandleFileSchema.parse(raw));
      candleCache.set(id, promise);
    }
    return promise;
  },
};

/** Unix seconds for every candle, prices back in USD. */
export function unpackCandles(file: CandleFile): Candle[] {
  const { t0, scale } = file;
  return file.candles.map(([hours, open, high, low, close, volume]): Candle => [
    t0 + hours * 3_600,
    open * scale,
    high * scale,
    low * scale,
    close * scale,
    volume,
  ]);
}
