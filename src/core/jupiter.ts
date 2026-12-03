import { z } from "zod";

/**
 * The contract between the "Trade on Jupiter" drawer and the server's proxy to Jupiter's Trigger API v2
 * (https://developers.jup.ag/docs/trigger, spec: developers.jup.ag/docs/openapi-spec/trigger/v2/trigger.yaml) and
 * Price API v3. Request bodies carry Jupiter's own field names, so the server adds only what is fixed (the challenge
 * and sign-in type, the auth mode) and forwards the rest. The server keeps no wallet state: the browser holds the
 * access token and sends it back as `Authorization: Bearer <accessToken>`.
 *
 * GET  /api/jupiter/mode                                  -> { mode }, how this server handles orders
 * GET  /api/jupiter/price?ids=<mint>,<mint>              -> Prices, from Jupiter's Price API v3
 * POST /api/jupiter/auth/challenge      ChallengeRequest -> ChallengeResponse
 * POST /api/jupiter/auth/verify         VerifyRequest    -> Session
 * POST /api/jupiter/vault                                -> Vault, registering one on first use
 * POST /api/jupiter/deposit/craft       CraftRequest     -> Crafted
 * POST /api/jupiter/orders/price        PriceOrderRequest -> Placed
 * POST /api/jupiter/orders/dca          DcaOrderRequest  -> Placed
 * GET  /api/jupiter/orders/:family                       -> OrderListing, the wallet's open orders
 * POST /api/jupiter/orders/:family/cancel/:id            -> CancelStarted
 * POST /api/jupiter/orders/:family/confirm-cancel/:id  ConfirmCancelRequest -> Placed
 *
 * Buys above the current price send a tight pool-derived slippageBps instead of Jupiter's 20% default. Buys below
 * and exits leave slippage unset, so Jupiter applies its defaults (auto slippage for take profits and buys below,
 * 20% for stops).
 *
 * Every failure answers ProxyError. The order routes exist in live mode only: in mock mode every other route answers
 * 503 with code `mock` and nothing reaches Jupiter, and the browser plays the order on its mock instead; in rehearsal
 * mode the order routes answer 503 with code `rehearsal`, and the browser simulates the signed deposit instead.
 */

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Wrapped SOL. Jupiter wraps native SOL on deposit. */
export const SOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * What the server's proxy does with an order. `mock` is the default, so no run places real orders unless JUPITER_MODE
 * says otherwise; the API key plays no part in the choice: in live mode it is optional.
 *
 * - `live`: each call goes to Jupiter, and a signed deposit places its order.
 * - `rehearsal`: sign-in, vault and deposit craft go to Jupiter, the wallet signs, and Solana simulates the signed
 *   deposit. The order routes are closed, so no order can be placed.
 * - `mock`: nothing reaches Jupiter.
 */
export const JupiterModeSchema = z.enum(["live", "rehearsal", "mock"]);
export type JupiterMode = z.infer<typeof JupiterModeSchema>;

/** Reads JUPITER_MODE: unset or blank is `mock`, and anything else must name a mode. */
export function jupiterModeOf(value: string | undefined): JupiterMode {
  const mode = JupiterModeSchema.safeParse(value?.trim() || "mock");
  if (!mode.success) throw new Error(`JUPITER_MODE must be one of ${JupiterModeSchema.options.join(", ")}; it is "${value}".`);
  return mode.data;
}

/** What GET /mode answers. */
export const JupiterModeResponseSchema = z.strictObject({ mode: JupiterModeSchema });
export type JupiterModeResponse = z.infer<typeof JupiterModeResponseSchema>;

export const AddressSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const Address = AddressSchema;
const Base64 = z.string().min(1);
/** An amount in the token's smallest unit, as Jupiter takes it. */
const RawAmount = z.string().regex(/^[1-9]\d*$/);
const UsdPrice = z.number().finite().positive();
const SlippageBps = z.number().int().min(0).max(10_000);
export const MIN_DCA_INTERVAL_SECONDS = 60;
export const MAX_DCA_INTERVAL_SECONDS = 31_536_000;
const SAME_MINT_MESSAGE = "inputMint and outputMint must be different";

/**
 * Every failure answers ProxyError. `rehearsal` is what the order routes answer on a rehearsal server, where no
 * order can be placed.
 */
export const ProxyErrorSchema = z.object({
  code: z.enum(["mock", "rehearsal", "invalid_request", "upstream"]),
  message: z.string(),
});
export type ProxyError = z.infer<typeof ProxyErrorSchema>;

/**
 * Keyed by mint. Jupiter leaves out a mint it has no reliable price for. Of Price API v3's fields
 * (createdAt, liquidity, blockId, priceChange24h) the drawer reads these two.
 */
export const PricesSchema = z.record(z.string(), z.object({ usdPrice: UsdPrice, decimals: z.number().int().nonnegative() }));
export type Prices = z.infer<typeof PricesSchema>;

/** The browser names the wallet; the server adds `type: "message"`, which Jupiter requires. */
export const ChallengeRequestSchema = z.strictObject({ walletPubkey: Address });
export type ChallengeRequest = z.infer<typeof ChallengeRequestSchema>;
/** Jupiter answers the type back, and a message to sign (never a transaction: our signer signs messages only). */
export const ChallengeResponseSchema = z.object({ type: z.literal("message"), challenge: z.string().min(1) });
export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;

/** `signature` is the wallet's signature of the challenge text, base58. */
export const VerifyRequestSchema = z.strictObject({ walletPubkey: Address, signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/) });
export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;
/** A 15-minute access token from authMode `access_refresh`. The refresh token stays out: a lapsed session signs the challenge again. */
export const SessionSchema = z.object({ accessToken: z.string().min(1), expiresAt: z.iso.datetime({ offset: true }) });
export type Session = z.infer<typeof SessionSchema>;

export const VaultSchema = z.object({ vaultPubkey: Address });
export type Vault = z.infer<typeof VaultSchema>;

const CraftCommon = { inputMint: Address, outputMint: Address, userAddress: Address, amount: RawAmount };
export const CraftRequestSchema = z
  .discriminatedUnion("orderType", [
    z.strictObject({ ...CraftCommon, orderType: z.literal("price"), orderSubType: z.enum(["single", "oco", "otoco"]) }),
    z.strictObject({ ...CraftCommon, orderType: z.literal("dca") }),
  ])
  .refine((o) => o.inputMint !== o.outputMint, { message: SAME_MINT_MESSAGE, path: ["outputMint"] });
export type CraftRequest = z.infer<typeof CraftRequestSchema>;
/**
 * `transaction` is the unsigned deposit, base64. `requestId` is single use, consumed as `depositRequestId`.
 * Jupiter also names where the deposit goes, which is what the drawer checks the transaction against:
 * `receiverAddress` is the vault, `inputTokenAccount` the vault's token account the deposited token lands in, and,
 * for a pair, `outputTokenAccount` the one the bought token will.
 */
export const CraftedSchema = z.object({
  transaction: Base64,
  requestId: z.string().min(1),
  receiverAddress: Address,
  inputTokenAccount: Address,
  outputTokenAccount: Address.optional(),
});
export type Crafted = z.infer<typeof CraftedSchema>;

const Deposit = {
  depositRequestId: z.string().min(1),
  depositSignedTx: Base64,
  userPubkey: Address,
  inputMint: Address,
  inputAmount: RawAmount,
  outputMint: Address,
};
const PriceCommon = { ...Deposit, triggerMint: Address, expiresAt: z.number().int().positive() };
const Condition = z.enum(["above", "below"]);

/** Jupiter takes exactly one of `triggerPriceUsd` or `trailingBps` on a single order, so they are two shapes. */
export const PriceOrderRequestSchema = z
  .union([
    z.strictObject({ ...PriceCommon, orderType: z.literal("single"), triggerCondition: Condition, triggerPriceUsd: UsdPrice, slippageBps: SlippageBps.optional() }),
    z.strictObject({ ...PriceCommon, orderType: z.literal("single"), triggerCondition: Condition, trailingBps: z.number().int().min(50).max(9000), slippageBps: SlippageBps.optional() }),
    z.strictObject({ ...PriceCommon, orderType: z.literal("oco"), tpPriceUsd: UsdPrice, slPriceUsd: UsdPrice, tpSlippageBps: SlippageBps.optional(), slSlippageBps: SlippageBps.optional() }),
    z.strictObject({
      ...PriceCommon,
      orderType: z.literal("otoco"),
      triggerCondition: Condition,
      triggerPriceUsd: UsdPrice,
      tpPriceUsd: UsdPrice,
      slPriceUsd: UsdPrice,
      slippageBps: SlippageBps.optional(),
      tpSlippageBps: SlippageBps.optional(),
      slSlippageBps: SlippageBps.optional(),
    }),
  ])
  .superRefine((o, ctx) => {
    if (o.inputMint === o.outputMint) ctx.addIssue({ code: "custom", path: ["outputMint"], message: SAME_MINT_MESSAGE });
    if (o.orderType === "oco" && o.tpPriceUsd <= o.slPriceUsd) {
      ctx.addIssue({ code: "custom", path: ["tpPriceUsd"], message: "tpPriceUsd must be above slPriceUsd" });
    }
    if (o.orderType === "otoco") {
      if (o.tpPriceUsd <= o.triggerPriceUsd) ctx.addIssue({ code: "custom", path: ["tpPriceUsd"], message: "tpPriceUsd must be above triggerPriceUsd" });
      if (o.slPriceUsd >= o.triggerPriceUsd) ctx.addIssue({ code: "custom", path: ["slPriceUsd"], message: "slPriceUsd must be below triggerPriceUsd" });
    }
  });
export type PriceOrderRequest = z.infer<typeof PriceOrderRequestSchema>;

/** Time-based only: the drawer places no price-conditional schedule. Jupiter defaults orderType when left out. */
export const DcaOrderRequestSchema = z
  .strictObject({
    ...Deposit,
    orderCount: z.number().int().min(2),
    intervalSeconds: z.number().int().min(MIN_DCA_INTERVAL_SECONDS).max(MAX_DCA_INTERVAL_SECONDS),
    orderType: z.literal("time_based"),
  })
  .refine((o) => o.inputMint !== o.outputMint, { message: SAME_MINT_MESSAGE, path: ["outputMint"] });
export type DcaOrderRequest = z.infer<typeof DcaOrderRequestSchema>;

/**
 * `txSignature` is the deposit on create and the withdrawal on confirm-cancel. A price order's create also says
 * whether its deposit has landed; `false` means the order is not active yet. DCA creates and cancels omit the field.
 */
export const PlacedSchema = z.object({ id: z.string().min(1), txSignature: z.string().min(1), depositConfirmed: z.boolean().optional() });
export type Placed = z.infer<typeof PlacedSchema>;

export const OrderFamilySchema = z.enum(["price", "dca"]);
export type OrderFamily = z.infer<typeof OrderFamilySchema>;

/** `transaction` is the unsigned withdrawal back to the wallet, base64. */
export const CancelStartedSchema = z.object({ transaction: Base64, requestId: z.string().min(1) });
export type CancelStarted = z.infer<typeof CancelStartedSchema>;

export const ConfirmCancelRequestSchema = z.strictObject({ signedTransaction: Base64, cancelRequestId: z.string().min(1) });
export type ConfirmCancelRequest = z.infer<typeof ConfirmCancelRequestSchema>;

/**
 * One of the wallet's orders, whichever family lists it. The server narrows Jupiter's two history items to this:
 * `state` is a price order's orderState or a DCA order's displayState, and amounts are in the smallest unit.
 */
export const ListedOrderSchema = z.object({
  id: z.string().min(1),
  state: z.string().min(1),
  inputMint: Address,
  outputMint: Address,
  inputAmount: z.string(),
  remainingInputAmount: z.string().optional(),
  triggerPriceUsd: UsdPrice.optional(),
  expiresAt: z.number().nullable().optional(),
});
export type ListedOrder = z.infer<typeof ListedOrderSchema>;

/** A page of the wallet's orders, newest first, in Jupiter's history envelope. */
export const OrderListingSchema = z.object({
  orders: z.array(ListedOrderSchema),
  pagination: z.object({ total: z.number(), limit: z.number(), offset: z.number() }),
});
export type OrderListing = z.infer<typeof OrderListingSchema>;
