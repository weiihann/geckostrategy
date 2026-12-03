/**
 * Typed, Zod-checked message boundary between the HTTP server thread and the QuickJS script workers.
 */
import { z } from "zod";
import type { Candle } from "../core/result";
import type { Intent, Market, Timeline, Zoom, ZoomRequest } from "../engine/api";
import type { ScriptCall, ScriptErrorKind } from "../script/error";
import { CandleSchema, FillReasonSchema, NoteSchema } from "./schemas";

const num = z.number();

export type SpendSpec =
  | { readonly kind: "usd"; readonly amount: number }
  | { readonly kind: "sol"; readonly amount: number; readonly candles: readonly Candle[] };

export interface WorkerMarket {
  readonly from: number;
  readonly to: number;
  readonly hourly: readonly Candle[];
  readonly zoom: readonly (readonly [number, Zoom])[];
  readonly supply: Market["supply"];
}

export interface PassLimits {
  readonly ms: number;
  readonly timeoutMessage: string;
  readonly memoryBytes: number;
  readonly stackBytes: number;
}

export interface WorkerRequest {
  readonly id: number;
  readonly source: string;
  readonly market: WorkerMarket;
  readonly minutes: readonly Candle[] | null;
  readonly spend: SpendSpec;
  readonly template: boolean;
  readonly limits: PassLimits;
}

export interface ScriptErrorPayload {
  readonly kind: ScriptErrorKind;
  readonly detail: string;
  readonly call: ScriptCall | null;
}

export type WorkerResponse =
  | { readonly kind: "ok"; readonly id: number; readonly timeline: Timeline; readonly elapsedMs: number }
  | { readonly kind: "script_error"; readonly id: number; readonly error: ScriptErrorPayload; readonly elapsedMs: number }
  | { readonly kind: "error"; readonly id: number; readonly message: string; readonly elapsedMs: number };

const SpendSpecSchema: z.ZodType<SpendSpec> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("usd"), amount: num.positive() }),
  z.object({ kind: z.literal("sol"), amount: num.positive(), candles: z.array(CandleSchema).min(1) }),
]);

const ZoomSchema: z.ZodType<Zoom> = z.object({
  minute: z.array(CandleSchema).nullable(),
  second: z.array(CandleSchema).nullable(),
});

const SupplySchema: z.ZodType<Market["supply"]> = z
  .object({ tokens: num, kind: z.enum(["circulating", "total"]) })
  .nullable();

const WorkerMarketSchema: z.ZodType<WorkerMarket> = z.object({
  from: num,
  to: num,
  hourly: z.array(CandleSchema),
  zoom: z.array(z.tuple([num, ZoomSchema])),
  supply: SupplySchema,
});

const PassLimitsSchema: z.ZodType<PassLimits> = z.object({
  ms: num.nonnegative(),
  timeoutMessage: z.string(),
  memoryBytes: num.int().positive(),
  stackBytes: num.int().positive(),
});

export const WorkerRequestSchema: z.ZodType<WorkerRequest> = z.object({
  id: num.int().nonnegative(),
  source: z.string(),
  market: WorkerMarketSchema,
  minutes: z.array(CandleSchema).nullable(),
  spend: SpendSpecSchema,
  template: z.boolean(),
  limits: PassLimitsSchema,
});

const ZoomRequestSchema: z.ZodType<ZoomRequest> = z.object({
  hour: num,
  timing: z.enum(["minute", "second"]),
});

const PortionSchema: z.ZodType<Intent["portion"]> = z.union([num, z.literal("rest"), z.null()]);

const IntentSchema: z.ZodType<Intent> = z.object({
  position: num,
  side: z.enum(["buy", "sell"]),
  ts: num,
  reason: FillReasonSchema,
  text: z.string(),
  tag: z.string().exactOptional(),
  usd: num.exactOptional(),
  marketPrice: num,
  portion: PortionSchema,
  timing: z.enum(["hour", "minute", "second"]),
  gap: z.boolean(),
  ambiguous: z.boolean(),
  atOpen: z.boolean().exactOptional(),
});

const TimelineSchema: z.ZodType<Timeline> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("zoom"), requests: z.array(ZoomRequestSchema) }),
  z.object({ kind: z.literal("done"), intents: z.array(IntentSchema), notes: z.array(NoteSchema) }),
]);

const ScriptErrorKindSchema: z.ZodType<ScriptErrorKind> = z.enum(["load", "runtime", "timeout", "memory", "orders"]);

const ScriptCallSchema: z.ZodType<ScriptCall> = z.object({
  now: num,
  event: z.enum(["bar", "fill"]),
});

const ScriptErrorPayloadSchema: z.ZodType<ScriptErrorPayload> = z.object({
  kind: ScriptErrorKindSchema,
  detail: z.string(),
  call: ScriptCallSchema.nullable(),
});

export const WorkerResponseSchema: z.ZodType<WorkerResponse> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), id: num.int().nonnegative(), timeline: TimelineSchema, elapsedMs: num.nonnegative() }),
  z.object({ kind: z.literal("script_error"), id: num.int().nonnegative(), error: ScriptErrorPayloadSchema, elapsedMs: num.nonnegative() }),
  z.object({ kind: z.literal("error"), id: num.int().nonnegative(), message: z.string(), elapsedMs: num.nonnegative() }),
]);
