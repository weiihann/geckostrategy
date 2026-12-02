import { z } from "zod";

/**
 * The contract between the "Trade on Jupiter" drawer and the server's proxy to Jupiter's Trigger API v2
 * (https://developers.jup.ag/docs/trigger). Request bodies carry Jupiter's own field names, so the server adds only
 * what is fixed (the API key, the message sign-in type, the auth mode) and forwards the rest. The server keeps no
 * wallet state: the browser holds the access token and sends it back as `Authorization: Bearer <accessToken>`.
 *
 * GET  /api/jupiter/price?ids=<mint>,<mint>              -> Prices, from Jupiter's Price API v3
 * POST /api/jupiter/auth/challenge      ChallengeRequest -> ChallengeResponse
 * POST /api/jupiter/auth/verify         VerifyRequest    -> Session
 * POST /api/jupiter/vault                                -> Vault, registering one on first use
 * POST /api/jupiter/deposit/craft       CraftRequest     -> Crafted
 * POST /api/jupiter/orders/price        PriceOrderRequest -> Placed
 * POST /api/jupiter/orders/dca          DcaOrderRequest  -> Placed
 * POST /api/jupiter/orders/:family/cancel/:id            -> CancelStarted
 * POST /api/jupiter/orders/:family/confirm-cancel/:id  ConfirmCancelRequest -> Placed
 *
 * Buys above the current price send a tight pool-derived slippageBps instead of Jupiter's 20% default. Buys below
 * and exits leave slippage unset, so Jupiter applies its defaults (auto slippage for take profits and buys below,
 * 20% for stops).
 *
 * Every failure answers ProxyError. Without JUPITER_API_KEY every route answers 503 with code `no_key`, and the
 * browser plays the order on its mock instead.
 */

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Wrapped SOL. Jupiter wraps native SOL on deposit. */
export const SOL_MINT = "So11111111111111111111111111111111111111112";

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

export const ProxyErrorSchema = z.object({
  code: z.enum(["no_key", "invalid_request", "upstream"]),
  message: z.string(),
});
export type ProxyError = z.infer<typeof ProxyErrorSchema>;

/** Keyed by mint. Jupiter leaves out a mint it has no reliable price for. */
export const PricesSchema = z.record(z.string(), z.object({ usdPrice: UsdPrice, decimals: z.number().int().nonnegative() }));
export type Prices = z.infer<typeof PricesSchema>;

export const ChallengeRequestSchema = z.strictObject({ walletPubkey: Address });
export type ChallengeRequest = z.infer<typeof ChallengeRequestSchema>;
export const ChallengeResponseSchema = z.object({ challenge: z.string().min(1) });
export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;

/** `signature` is the wallet's signature of the challenge text, base58. */
export const VerifyRequestSchema = z.strictObject({ walletPubkey: Address, signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/) });
export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;
/** A 15-minute access token. The refresh token stays out: a lapsed session signs the challenge again. */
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
/** `transaction` is the unsigned deposit, base64. `requestId` is single use, consumed as `depositRequestId`. */
export const CraftedSchema = z.object({ transaction: Base64, requestId: z.string().min(1) });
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

export const DcaOrderRequestSchema = z
  .strictObject({
    ...Deposit,
    orderCount: z.number().int().min(2),
    intervalSeconds: z.number().int().min(MIN_DCA_INTERVAL_SECONDS).max(MAX_DCA_INTERVAL_SECONDS),
    orderType: z.literal("time_based"),
  })
  .refine((o) => o.inputMint !== o.outputMint, { message: SAME_MINT_MESSAGE, path: ["outputMint"] });
export type DcaOrderRequest = z.infer<typeof DcaOrderRequestSchema>;

/** `txSignature` is the deposit on create and the withdrawal on confirm-cancel. */
export const PlacedSchema = z.object({ id: z.string().min(1), txSignature: z.string().min(1) });
export type Placed = z.infer<typeof PlacedSchema>;

export const OrderFamilySchema = z.enum(["price", "dca"]);
export type OrderFamily = z.infer<typeof OrderFamilySchema>;

/** `transaction` is the unsigned withdrawal back to the wallet, base64. */
export const CancelStartedSchema = z.object({ transaction: Base64, requestId: z.string().min(1) });
export type CancelStarted = z.infer<typeof CancelStartedSchema>;

export const ConfirmCancelRequestSchema = z.strictObject({ signedTransaction: Base64, cancelRequestId: z.string().min(1) });
export type ConfirmCancelRequest = z.infer<typeof ConfirmCancelRequestSchema>;
