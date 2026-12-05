/**
 * A pool's fee, read from the pool's own program on Solana.
 *
 * CoinGecko lists no fee for a Solana pool. The program that owns the pool account does. Each of the four programs
 * below keeps its fee in the pool's account or in a config the pool names, so the reader is keyed by that owner. It
 * reads with getMultipleAccounts through the RPC the wallet routes use. A read that fails says why and the run charges
 * the default fee and notes it, so an outage, a rate limit or a program nobody knows never fails a run. A fee it read
 * is kept in the store under the pool, with its slot, for a day.
 *
 * PumpSwap is the one program whose fee moves, and each case was measured on the program's own swap events on
 * 2026-12-05. A pool Pump made for a migrated coin pays by a table of market cap tiers, in SOL for a SOL pool and in
 * USDC for a USDC pool, so the reader returns the table and the supply it is read against, and the engine finds each
 * order's own tier (src/engine/fees.ts). A pool anyone made pays the table's flat fee, and a migrated coin paired with
 * another token pays the exotic flat fee. A coin with its own creator fee pays that on top of the global LP and
 * protocol fee. Mayhem mode and a boost change none of these.
 */
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { FeeFactsSchema, type FeeFacts, type FeeSchedule, type FeeTier } from "../core/fee";
import { USDC_MINT } from "../core/jupiter";
import type { Candle } from "../core/result";
import { assumedFee, knownFee, runFee, SILENT_FEE_NOTE, tierAt, type RunFee } from "../engine/fees";
import type { PoolAddress } from "../ingest/coingecko";
import { log } from "../ingest/log";
import { SolanaUnavailable, accountsAt, type RpcAccount, type SolanaRpc } from "./solana";
import type { SavedStore } from "./store";

export type FeeDex = "raydium_amm_v4" | "raydium_cpmm" | "meteora_dlmm" | "pumpswap";

/** Why nothing could be read: Solana did not answer, the program that owns the pool is not one the reader knows, or the pool's accounts are not what its program writes. */
export type Unread = "rpc" | "unknown_program" | "account";

/** One pool's fee as its program sets it on Solana, or why nothing could be read. */
export type PoolFee =
  | { readonly kind: "read"; readonly dex: FeeDex; readonly fee: FeeFacts }
  | { readonly kind: "unread"; readonly why: Unread };

const PoolFeeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read"), dex: z.enum(["raydium_amm_v4", "raydium_cpmm", "meteora_dlmm", "pumpswap"]), fee: FeeFactsSchema }),
  z.object({ kind: z.literal("unread"), why: z.enum(["rpc", "unknown_program", "account"]) }),
]);

/** The fee a decoder found, before the reader adds the slot it was read at. */
interface Decoded {
  readonly bps: number;
  readonly source: string;
  readonly schedule?: FeeSchedule;
  readonly leftOut?: NonNullable<FeeFacts["leftOut"]>;
}

/** What a decoder still needs after the pool's own account: the accounts to read, and how the fee is read from them, each null when it does not exist. */
interface Pending {
  readonly addresses: readonly string[];
  readonly finish: (accounts: readonly (Uint8Array | null)[]) => Decoded | Promise<Decoded>;
}

/** One program's fee: the DEX it belongs to, and how the fee is read from a pool its program owns. */
interface Decoder {
  readonly dex: FeeDex;
  readonly start: (pool: Uint8Array) => { readonly fee: Decoded } | Pending;
}

/** The account is shorter than its layout, or not what the program writes. */
class UnreadAccount extends Error {}

const need = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new UnreadAccount();
  return value;
};

const byte = (d: Uint8Array, at: number): number | null => (at < d.length ? d[at]! : null);

/** A little-endian unsigned integer of `width` bytes at `at`. Null past the end of the data. */
function uint(d: Uint8Array, at: number, width: number): number | null {
  if (at + width > d.length) return null;
  let value = 0;
  for (let i = width - 1; i >= 0; i--) value = value * 256 + d[at + i]!;
  return value;
}

/** A little-endian signed integer of 8 bytes at `at`, read through its two halves so every lamport is exact. Null past the end of the data. */
function int64(d: Uint8Array, at: number): number | null {
  const low = uint(d, at, 4);
  const high = uint(d, at + 4, 4);
  if (low === null || high === null) return null;
  return (high >= 2 ** 31 ? high - 2 ** 32 : high) * 2 ** 32 + low;
}

const key = (d: Uint8Array, at: number): string | null => (at + 32 > d.length ? null : new PublicKey(d.subarray(at, at + 32)).toBase58());

/** Whether the account opens with an Anchor account's discriminator, given in hex. */
const opensWith = (d: Uint8Array, discriminator: string): boolean =>
  d.length >= 8 && Array.from(d.subarray(0, 8)).every((b, i) => b === Number.parseInt(discriminator.slice(i * 2, i * 2 + 2), 16));

/** Three basis point figures side by side, the LP, protocol and creator fees, added. Null past the end of the data. */
function feeTriple(d: Uint8Array, at: number): number | null {
  const [lp, protocol, creator] = [uint(d, at, 8), uint(d, at + 8, 8), uint(d, at + 16, 8)];
  return lp === null || protocol === null || creator === null ? null : lp + protocol + creator;
}

const RAYDIUM_AMM_V4 = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const RAYDIUM_CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const METEORA_DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const PUMPSWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** The program that ran a coin's bonding curve. A pool it migrated has, for the coin's mint, this program's `pool-authority` PDA as its creator. */
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
/** PumpSwap's fee table, the PDA of the seeds "fee_config" and the PumpSwap program under the Pump Fees program. */
const FEE_TABLE = "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx";
/** PumpSwap's global settings, the PDA of the seed "global_config". */
const GLOBAL_CONFIG = "ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const PUMP_TIER_SOURCE = "PumpSwap tier, market cap at the fill";

/** Raydium AMM v4 keeps its trade fee in the pool's own state, as a numerator over a denominator of 10,000 at offsets 144 and 152. */
const raydiumAmmV4: Decoder = {
  dex: "raydium_amm_v4",
  start: (pool) => {
    const numerator = need(uint(pool, 144, 8));
    const denominator = need(uint(pool, 152, 8));
    if (denominator === 0) throw new UnreadAccount();
    return { fee: { bps: (numerator * 10_000) / denominator, source: "Raydium AMM v4, pool state" } };
  },
};

/**
 * Raydium CPMM keeps the trade fee in the config the pool names, in millionths, and adds the config's creator fee
 * when the pool has it on. The byte before that switch says which token the creator fee is taken in, not whether it is on.
 */
const raydiumCpmm: Decoder = {
  dex: "raydium_cpmm",
  start: (pool) => {
    if (!opensWith(pool, "f7ede3f5d7c3de46")) throw new UnreadAccount();
    const creatorFeeOn = need(byte(pool, 390)) === 1;
    return {
      addresses: [need(key(pool, 8))],
      finish: ([account]) => {
        const config = need(account);
        if (!opensWith(config, "daf42168cbcb2b6f")) throw new UnreadAccount();
        const creatorFee = creatorFeeOn ? need(uint(config, 108, 8)) : 0;
        return { bps: (need(uint(config, 12, 8)) + creatorFee) / 100, source: `Raydium CPMM, config ${need(uint(config, 10, 2))}` };
      },
    };
  },
};

/** Meteora DLMM fixes its base fee at creation from the base factor, the bin step and the power factor, in billionths of a swap. The variable fee it adds later is left out. */
const meteoraDlmm: Decoder = {
  dex: "meteora_dlmm",
  start: (pool) => {
    if (!opensWith(pool, "210b3162b565b10d")) throw new UnreadAccount();
    const baseFactor = need(uint(pool, 8, 2));
    const powerFactor = need(byte(pool, 34));
    const binStep = need(uint(pool, 80, 2));
    return { fee: { bps: (baseFactor * binStep * 10 * 10 ** powerFactor) / 100_000, source: "Meteora DLMM, base fee", leftOut: "variable_fee" } };
  },
};

/** A vector of fee tiers at `at`: each a 16-byte market cap threshold in the quote's smallest units and a fee triple. Also where it ends. */
function tierVector(d: Uint8Array, at: number, scale: number): { readonly tiers: FeeTier[]; readonly end: number } {
  const count = need(uint(d, at, 4));
  const tiers = Array.from({ length: count }, (_, i): FeeTier => {
    const entry = at + 4 + i * 40;
    return { marketCap: need(uint(d, entry, 16)) / scale, bps: need(feeTriple(d, entry + 16)) };
  });
  return { tiers, end: at + 4 + count * 40 };
}

/**
 * PumpSwap. A pool Pump made for a migrated coin has the pump program's `pool-authority` PDA for the coin's mint as
 * its creator, and pays the fee table's tier for the pool's market cap in its quote token. Any other pool pays the
 * table's flat fee, and a migrated coin paired with another token its exotic flat fee. A coin that carried its own
 * creator fee over from its curve pays that fee on top of the global LP and protocol fee, whatever its pair.
 */
const pumpSwap: Decoder = {
  dex: "pumpswap",
  start: (pool) => {
    if (!opensWith(pool, "f19a6d0411b16dbc")) throw new UnreadAccount();
    const creator = need(key(pool, 11));
    const baseMint = need(key(pool, 43));
    const quoteMint = need(key(pool, 75));
    // Pools written before an appended field existed are shorter, and read the same as zero there.
    const ownCreatorFee = uint(pool, 261, 8) ?? 0;
    return {
      addresses: [baseMint, need(key(pool, 139)), need(key(pool, 171)), FEE_TABLE, GLOBAL_CONFIG],
      finish: async ([mint, baseVault, quoteVault, tableAccount, globalAccount]) => {
        const table = need(tableAccount);
        const global = need(globalAccount);
        if (!opensWith(table, "8f3492bbdb7b4c9b") || !opensWith(global, "95089ccaa0fcb0d9")) throw new UnreadAccount();
        // The table opens with its bump and the admin's key, then the flat fees, the tiers by SOL market cap, the tiers by USDC market cap, and the exotic flat fees.
        const flat = need(feeTriple(table, 41));
        const solTiers = tierVector(table, 65, 1e9);
        const usdcTiers = tierVector(table, solTiers.end, 1e6);
        if (ownCreatorFee > 0) return { bps: need(uint(global, 40, 8)) + need(uint(global, 48, 8)) + ownCreatorFee, source: "PumpSwap, custom creator fee" };
        const migrated = (await PublicKey.findProgramAddress([new TextEncoder().encode("pool-authority"), new PublicKey(baseMint).toBytes()], PUMP))[0].equals(new PublicKey(creator));
        if (!migrated) return { bps: flat, source: "PumpSwap, flat fee" };
        const tiers = quoteMint === WSOL_MINT ? solTiers.tiers : quoteMint === USDC_MINT ? usdcTiers.tiers : null;
        if (tiers === null) return { bps: need(feeTriple(table, usdcTiers.end)), source: "PumpSwap, flat fee" };
        const [first, ...rest] = tiers;
        if (first === undefined) throw new UnreadAccount();
        const mintData = need(mint);
        const decimals = need(byte(mintData, 44));
        const supply = need(uint(mintData, 36, 8)) / 10 ** decimals;
        const schedule: FeeSchedule = { quote: quoteMint === WSOL_MINT ? "SOL" : "USDC", supply, tiers: [first, ...rest] };
        // The tier the pool sits in now, as the program finds it: the effective quote reserve times the supply over the base reserve. The effective quote reserve is what is in the quote vault plus the pool's virtual quote reserves, which are a boost less the fees waiting in the vault, and can be negative. The program prices and tiers on that sum, not on the vault alone.
        const baseReserve = need(uint(need(baseVault), 64, 8)) / 10 ** decimals;
        const quoteReserve = (need(uint(need(quoteVault), 64, 8)) + need(int64(pool, 245))) / 10 ** (schedule.quote === "SOL" ? 9 : 6);
        return { bps: tierAt(schedule.tiers, baseReserve > 0 ? (quoteReserve / baseReserve) * supply : 0), source: PUMP_TIER_SOURCE, schedule };
      },
    };
  },
};

/** The programs whose fee is read, by the owner of the pool account. */
const DECODERS: ReadonlyMap<string, Decoder> = new Map([
  [RAYDIUM_AMM_V4, raydiumAmmV4],
  [RAYDIUM_CPMM, raydiumCpmm],
  [METEORA_DLMM, meteoraDlmm],
  [PUMPSWAP, pumpSwap],
]);

export interface PoolFees {
  /** One pool's fee as its program sets it on Solana, or why nothing could be read. A fee read a day ago answers from the store. */
  read(pool: PoolAddress): Promise<PoolFee>;
  /** Many pools' fees, each on its own or unread, read in two rounds of calls to Solana at most. */
  readAll(pools: readonly PoolAddress[]): Promise<ReadonlyMap<PoolAddress, PoolFee>>;
}

/** A program sets a pool's fee when the pool is created, so a read answers for a day. Pump's table can change by a vote, and a day is soon enough to see that. */
const FEE_TTL_MS = 24 * 3_600_000;
/** The most accounts getMultipleAccounts takes in one call. */
const ACCOUNTS_PER_CALL = 100;

const unread = (why: Unread): PoolFee => ({ kind: "unread", why });
const dataOf = (account: RpcAccount | null): Uint8Array | null => (account === null ? null : Uint8Array.from(atob(account.data[0]), (c) => c.charCodeAt(0)));
function* chunks<T>(items: readonly T[]): Generator<readonly T[]> {
  for (let i = 0; i < items.length; i += ACCOUNTS_PER_CALL) yield items.slice(i, i + ACCOUNTS_PER_CALL);
}

export function feeReader(deps: { readonly rpc: SolanaRpc; readonly store: Pick<SavedStore, "fee" | "putFee"> }): PoolFees {
  const stored = (pool: PoolAddress): PoolFee | null => {
    const text = deps.store.fee(pool, FEE_TTL_MS);
    if (text === null) return null;
    const parsed = PoolFeeSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  };

  /** Reads each pool's own account, then the accounts its decoder names, and finishes every fee. */
  async function fromChain(pools: readonly PoolAddress[], out: Map<PoolAddress, PoolFee>): Promise<void> {
    const waiting: (Pending & { readonly pool: PoolAddress; readonly dex: FeeDex })[] = [];
    let slot = 0;
    for (const batch of chunks(pools)) {
      const own = await accountsAt(deps.rpc, batch);
      slot = own.slot;
      for (const [i, pool] of batch.entries()) {
        const account = own.accounts[i] ?? null;
        if (account === null) {
          out.set(pool, unread("account"));
          continue;
        }
        const decoder = DECODERS.get(account.owner);
        if (decoder === undefined) {
          out.set(pool, unread("unknown_program"));
          continue;
        }
        try {
          const step = decoder.start(need(dataOf(account)));
          if ("fee" in step) out.set(pool, { kind: "read", dex: decoder.dex, fee: { ...step.fee, asOf: own.slot } });
          else waiting.push({ pool, dex: decoder.dex, ...step });
        } catch (error) {
          if (!(error instanceof UnreadAccount)) throw error;
          out.set(pool, unread("account"));
        }
      }
    }
    const addresses = [...new Set(waiting.flatMap((w) => w.addresses))];
    const found = new Map<string, Uint8Array | null>();
    for (const batch of chunks(addresses)) {
      const more = await accountsAt(deps.rpc, batch);
      slot = more.slot;
      batch.forEach((address, i) => found.set(address, dataOf(more.accounts[i] ?? null)));
    }
    for (const { pool, dex, addresses, finish } of waiting) {
      try {
        const fee = await finish(addresses.map((address) => found.get(address) ?? null));
        out.set(pool, { kind: "read", dex, fee: { ...fee, asOf: slot } });
      } catch (error) {
        if (!(error instanceof UnreadAccount)) throw error;
        out.set(pool, unread("account"));
      }
    }
  }

  async function readAll(pools: readonly PoolAddress[]): Promise<ReadonlyMap<PoolAddress, PoolFee>> {
    const out = new Map<PoolAddress, PoolFee>();
    const fresh: PoolAddress[] = [];
    for (const pool of pools) {
      if (out.has(pool)) continue;
      const hit = stored(pool);
      if (hit === null) fresh.push(pool);
      else out.set(pool, hit);
    }
    if (fresh.length > 0) {
      const started = Date.now();
      try {
        await fromChain(fresh, out);
      } catch (error) {
        // Solana did not answer, or answered in a shape this reader does not know, so every pool still waiting is unread.
        if (!(error instanceof SolanaUnavailable)) throw error;
        for (const pool of fresh) if (!out.has(pool)) out.set(pool, unread("rpc"));
      }
      const read = fresh.filter((pool) => out.get(pool)?.kind === "read").length;
      log("fee.read", { pools: fresh.length, read, unread: fresh.length - read, ms: Date.now() - started });
      for (const pool of fresh) {
        const fee = out.get(pool);
        if (fee?.kind === "read") deps.store.putFee(pool, fee);
      }
    }
    // Answered in the order asked, whatever order the reads finished in.
    const answered = new Map<PoolAddress, PoolFee>();
    for (const pool of pools) {
      const fee = out.get(pool);
      if (fee !== undefined) answered.set(pool, fee);
    }
    return answered;
  }

  return {
    readAll,
    read: async (pool) => (await readAll([pool])).get(pool) ?? unread("rpc"),
  };
}

const WHY: Record<Unread, (dex: string) => string> = {
  rpc: () => "Solana did not answer, so the pool's fee could not be read.",
  unknown_program: (dex) => `GeckoStrategy does not read the fee of a ${dex} pool yet.`,
  account: (dex) => `The pool's accounts on Solana are not what GeckoStrategy expects of a ${dex} pool, so its fee could not be read.`,
};

/**
 * The fee a run charges and its notes. CoinGecko's fee comes first where it lists one. Otherwise Solana's read does,
 * and a fee that follows the pool's market cap is read across the period's candles. Whatever could not be read is the
 * default fee, and a warning says why.
 */
export function resolveFee(input: {
  /** The fee CoinGecko lists, when it lists one. */
  readonly listed: FeeFacts | null;
  /** What Solana said, when CoinGecko lists none. Null otherwise. */
  readonly read: PoolFee | null;
  /** The pool's DEX as CoinGecko names it, for the programs the reader does not know. */
  readonly dex: string;
  /** The period's hourly candles. */
  readonly candles: readonly Candle[];
  readonly solUsd: (tsMs: number) => number;
}): RunFee {
  if (input.listed !== null) return knownFee(input.listed);
  const read = input.read;
  if (read === null || read.kind === "unread") {
    const why = WHY[read === null ? "rpc" : read.why](input.dex);
    // Solana's silence passes, so the run that charged this fee is marked as one to make again (src/server/run.ts).
    return read !== null && read.why === "rpc" ? assumedFee(why, SILENT_FEE_NOTE) : assumedFee(why);
  }
  return knownFee(runFee(read.fee, input.candles, input.solUsd));
}
