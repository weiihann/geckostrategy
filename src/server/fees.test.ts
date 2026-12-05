import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { feeText } from "../core/fee";
import type { Candle, Note } from "../core/result";
import { poolAddress, type PoolAddress } from "../ingest/coingecko";
import { SILENT_FEE_NOTE } from "../engine";
import { FWOGZARD, JUP, OPTIMUS, PUMP_USDC, SPCX7F, STEADY, TRUMP, TSLAX, WEIRDCORE, WIF, WORM_USDC, captured } from "./feeFixtures";
import { solanaOf } from "./fixture";
import { feeReader, resolveFee, type PoolFee, type Unread } from "./fees";
import { solanaRpc, type RpcAccount } from "./solana";
import { openSavedStore } from "./store";

type Set = Readonly<Record<string, { readonly owner: string; readonly data: string }>>;
const SETS: readonly Set[] = [WIF, STEADY, JUP, SPCX7F, FWOGZARD, PUMP_USDC, WORM_USDC, OPTIMUS, TRUMP, TSLAX, WEIRDCORE];
/** The pool each captured set is keyed by. */
const poolOf = (set: Set): PoolAddress => poolAddress.parse(Object.keys(set)[0]!);
const SLOT = 477_800_345;
const STEADY_CONFIG = "2fGXL8uhqxJ4tpgtosHZXT4zcQap6j62z3bMDxdkMvy5";
const FEE_TABLE = "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx";

/** A Solana that holds `accounts` at `slot`, the fee reader over it, and the addresses each call asked for. */
function chain(slot = SLOT, accounts: ReadonlyMap<string, RpcAccount> = new Map(SETS.flatMap((set) => Object.entries(set).map(([address, account]) => [address, captured(account)] as const)))) {
  const solana = solanaOf(accounts, slot);
  return { ...solana, fees: feeReader({ rpc: solanaRpc("https://rpc.test", solana.send), store: openSavedStore(":memory:") }) };
}

/** A fetch that fails before it reaches Solana. */
const unreachable: typeof fetch = Object.assign(
  async () => {
    throw new Error("socket closed");
  },
  { preconnect: () => {} },
);

describe("the fee reader", () => {
  test("reads a Raydium AMM v4 pool's trade fee from its own state, in one call", async () => {
    const { fees, asked } = chain();
    expect(await fees.read(poolOf(WIF))).toEqual({ kind: "read", dex: "raydium_amm_v4", fee: { bps: 25, source: "Raydium AMM v4, pool state", asOf: SLOT } });
    expect(asked).toEqual([[poolOf(WIF)]]);
  });

  test("reads a Raydium CPMM pool's trade fee and creator fee from the config the pool names, in a second call", async () => {
    const { fees, asked } = chain();
    const read = await fees.read(poolOf(STEADY));
    expect(read).toEqual({ kind: "read", dex: "raydium_cpmm", fee: { bps: 205, source: "Raydium CPMM, config 2", asOf: SLOT } });
    expect(asked).toEqual([[poolOf(STEADY)], [STEADY_CONFIG]]);
  });

  test("reads a Meteora DLMM pool's base fee, and marks the variable fee it leaves out", async () => {
    const read = await chain().fees.read(poolOf(JUP));
    expect(read).toEqual({ kind: "read", dex: "meteora_dlmm", fee: { bps: 15, source: "Meteora DLMM, base fee", leftOut: "variable_fee", asOf: SLOT } });
  });

  test("reads a migrated coin's PumpSwap pool against SOL as the tier table, with the supply it is read against and the tier the pool sits in now", async () => {
    const read = await chain().fees.read(poolOf(SPCX7F));
    if (read.kind !== "read") throw new Error("the read should have succeeded");
    const { fee } = read;
    expect(fee).toMatchObject({ bps: 125, source: "PumpSwap tier, market cap at the fill", asOf: SLOT, schedule: { quote: "SOL", supply: 999_908_619.851896 } });
    const tiers = fee.schedule?.tiers ?? [];
    expect(tiers).toHaveLength(25);
    expect(tiers[0]).toEqual({ marketCap: 0, bps: 125 });
    expect(tiers[1]).toEqual({ marketCap: 420, bps: 120 });
    expect(tiers.at(-1)).toEqual({ marketCap: 98_240, bps: 30 });
  });

  test("reads the tier a boosted pool sits in now from the effective quote reserves, which is the tier its program charges", async () => {
    // WEIRDCORE's pool carries a boost of about 17.57 SOL in its virtual quote reserves. Its quote vault alone puts it near 2,450 SOL, the 115 bps tier. With the boost it sits near 2,638 SOL, the 110 bps tier, and a sell the program made at this slot paid 110 bps.
    const read = await chain().fees.read(poolOf(WEIRDCORE));
    expect(read).toMatchObject({ kind: "read", dex: "pumpswap", fee: { bps: 110, source: "PumpSwap tier, market cap at the fill", asOf: SLOT, schedule: { quote: "SOL" } } });
  });

  test("reads a migrated coin's PumpSwap pool against USDC as the stable tier table", async () => {
    const read = await chain().fees.read(poolOf(WORM_USDC));
    if (read.kind !== "read") throw new Error("the read should have succeeded");
    const { fee } = read;
    expect(fee).toMatchObject({ bps: 125, source: "PumpSwap tier, market cap at the fill", asOf: SLOT, schedule: { quote: "USDC" } });
    const tiers = fee.schedule?.tiers ?? [];
    expect(tiers[0]).toEqual({ marketCap: 0, bps: 125 });
    expect(tiers[1]).toEqual({ marketCap: 59_000, bps: 120 });
    expect(tiers.at(-1)).toEqual({ marketCap: 20_000_000, bps: 30 });
  });

  test("reads the flat fee of a PumpSwap pool anyone made, against SOL or against USDC", async () => {
    const { fees } = chain();
    const flat: PoolFee = { kind: "read", dex: "pumpswap", fee: { bps: 30, source: "PumpSwap, flat fee", asOf: SLOT } };
    expect(await fees.read(poolOf(FWOGZARD))).toEqual(flat);
    expect(await fees.read(poolOf(PUMP_USDC))).toEqual(flat);
  });

  test("reads a migrated coin's own creator fee on top of the global LP and protocol fee, and the flat fee for a coin paired with another token", async () => {
    const { fees } = chain();
    expect(await fees.read(poolOf(OPTIMUS))).toEqual({ kind: "read", dex: "pumpswap", fee: { bps: 125, source: "PumpSwap, custom creator fee", asOf: SLOT } });
    expect(await fees.read(poolOf(TRUMP))).toEqual({ kind: "read", dex: "pumpswap", fee: { bps: 30, source: "PumpSwap, flat fee", asOf: SLOT } });
  });

  test("names no fee for a pool whose program it does not read", async () => {
    expect(await chain().fees.read(poolOf(TSLAX))).toEqual({ kind: "unread", why: "unknown_program" });
  });

  test("a pool that is no account, or whose accounts are missing, cut short or not what its program writes, is unread", async () => {
    const wif = WIF[poolOf(WIF)]!;
    const held = new Map(SETS.flatMap((set) => Object.entries(set).map(([address, account]) => [address, captured(account)] as const)));
    held.set(poolOf(WIF), captured({ owner: wif.owner, data: wif.data.slice(0, 132) }));
    // STEADY's config address now holds another program's account, and the fee table SPCX7F's tiers come from is gone.
    held.set(STEADY_CONFIG, captured(wif));
    held.delete(FEE_TABLE);
    const { fees } = chain(SLOT, held);
    const unread: PoolFee = { kind: "unread", why: "account" };
    expect(await fees.read(poolOf(WIF))).toEqual(unread);
    expect(await fees.read(poolOf(STEADY))).toEqual(unread);
    expect(await fees.read(poolOf(SPCX7F))).toEqual(unread);
    expect(await fees.read(poolAddress.parse("11111111111111111111111111111111"))).toEqual(unread);
  });

  test("Solana not answering, or refusing for too many calls, leaves the fee unread and throws nothing", async () => {
    const limited: typeof fetch = Object.assign(
      async () => Response.json({ jsonrpc: "2.0", error: { code: -32_902, message: "Too many requests for a specific RPC call" }, id: 1 }),
      { preconnect: () => {} },
    );
    for (const send of [unreachable, limited]) {
      const fees = feeReader({ rpc: solanaRpc("https://rpc.test", send), store: openSavedStore(":memory:") });
      expect(await fees.read(poolOf(STEADY))).toEqual({ kind: "unread", why: "rpc" });
    }
  });

  test("keeps a fee it read in the store under its pool with its slot, so a later server asks Solana for nothing", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "gs-fee-")), "saved.sqlite");
    const { send, asked } = chain();
    const read = await feeReader({ rpc: solanaRpc("https://rpc.test", send), store: openSavedStore(path) }).read(poolOf(STEADY));
    expect(asked).toHaveLength(2);
    const later = feeReader({ rpc: solanaRpc("https://rpc.test", unreachable), store: openSavedStore(path) });
    expect(await later.read(poolOf(STEADY))).toEqual(read);
    expect(asked).toHaveLength(2);
  });

  test("reads many pools in two rounds of calls, whatever their programs", async () => {
    const { fees, asked } = chain();
    const pools = [poolOf(WIF), poolOf(STEADY), poolOf(SPCX7F), poolOf(TSLAX)];
    const all = await fees.readAll(pools);
    expect([...all.keys()]).toEqual(pools);
    expect(all.get(poolOf(WIF))).toMatchObject({ kind: "read", fee: { bps: 25 } });
    expect(all.get(poolOf(STEADY))).toMatchObject({ kind: "read", fee: { bps: 205 } });
    expect(all.get(poolOf(SPCX7F))).toMatchObject({ kind: "read", fee: { source: "PumpSwap tier, market cap at the fill" } });
    expect(all.get(poolOf(TSLAX))).toEqual({ kind: "unread", why: "unknown_program" });
    // The four pools in one call, then the config, the mint, the two vaults, the fee table and the global config in another.
    expect(asked).toHaveLength(2);
    expect(asked[1]).toHaveLength(6);
  });
});

const HOUR = 3_600;
const T0 = Date.UTC(2026, 10, 1) / 1000;
/** `hours` hourly candles at one USD price. */
const flat = (price: number, hours: number, from = T0): Candle[] => Array.from({ length: hours }, (_, i): Candle => [from + i * HOUR, price, price, price, price, 100]);
const solUsd = () => 100;
/** SPCX7F's market cap at a USD price with SOL at $100: 999.9M tokens, so $1 is about 10M SOL and $0.00001 about 100 SOL. */
const RICH = flat(1, 4);
const POOR = flat(0.00001, 6, T0 + 4 * HOUR);
const AT = "read on Solana at slot 477,800,345";

describe("what a run says about its fee", () => {
  test("CoinGecko's listed fee comes first", () => {
    const fee = resolveFee({ listed: { bps: 25, source: "CoinGecko", asOf: null }, read: null, dex: "raydium", candles: [], solUsd });
    expect(fee.notes).toEqual([{ level: "info", code: "pool_fee", text: "Each swap pays 25 bps, the fee CoinGecko lists for this pool." }]);
  });

  test("a fee read from Solana names the DEX, the account and the slot, for each program", async () => {
    const notes = async (set: Set) => resolveFee({ listed: null, read: await chain().fees.read(poolOf(set)), dex: "fixture", candles: RICH, solUsd }).notes;
    const info = (text: string): Note[] => [{ level: "info", code: "pool_fee", text }];
    expect(await notes(WIF)).toEqual(info(`Each swap pays 25 bps from Raydium AMM v4, pool state, ${AT}.`));
    expect(await notes(STEADY)).toEqual(info(`Each swap pays 205 bps from Raydium CPMM, config 2, ${AT}.`));
    expect(await notes(JUP)).toEqual([
      ...info(`Each swap pays 15 bps from Meteora DLMM, base fee, ${AT}.`),
      { level: "info", code: "dlmm_variable_fee", text: "Meteora DLMM also adds a variable fee when trading is busy. It is left out, so each swap pays the base fee alone." },
    ]);
    expect(await notes(FWOGZARD)).toEqual(info(`Each swap pays 30 bps from PumpSwap, flat fee, ${AT}.`));
    expect(await notes(OPTIMUS)).toEqual(info(`Each swap pays 125 bps from PumpSwap, custom creator fee, ${AT}.`));
  });

  test("a fee that follows the market cap is read at each candle's close, and a tier that holds needs no more said", async () => {
    const fee = resolveFee({ listed: null, read: await chain().fees.read(poolOf(SPCX7F)), dex: "pumpswap", candles: RICH, solUsd });
    expect(fee.facts).toMatchObject({ bps: 30, moves: [{ fromMs: T0 * 1000, bps: 30 }] });
    expect(fee.notes).toEqual([{ level: "info", code: "pool_fee", text: `Each swap pays 30 bps from PumpSwap tier, market cap at the fill, ${AT}.` }]);
    expect(feeText(fee.facts)).toBe("fee 0.30% from PumpSwap tier, market cap at the fill");
  });

  test("a pool that crosses a tier inside the period is charged at each moment, and the note says when it moved", async () => {
    const fee = resolveFee({ listed: null, read: await chain().fees.read(poolOf(SPCX7F)), dex: "pumpswap", candles: [...RICH, ...POOR], solUsd });
    expect(fee.facts).toMatchObject({ bps: 30, moves: [{ fromMs: T0 * 1000, bps: 30 }, { fromMs: (T0 + 4 * HOUR) * 1000, bps: 125 }] });
    expect(fee.notes).toEqual([
      {
        level: "info",
        code: "pool_fee",
        text: `Each swap pays the tier of its own moment, by market cap. It was 30 bps at the start of the period, then 125 bps from Nov 1, 04:00 UTC. The tiers were ${AT}.`,
      },
    ]);
    expect(feeText(fee.facts)).toBe("fee 0.30% to 1.25% from PumpSwap tier, market cap at the fill");
  });

  test("a fee nobody could read is an assumption, and the warning says why", () => {
    const assumed = { bps: 25, source: "default", asOf: null };
    const warning = (why: Unread, dex: string) => resolveFee({ listed: null, read: { kind: "unread", why }, dex, candles: [], solUsd }).notes;
    // Solana's silence passes, so that one warning carries its own code and the run that charged it is made again.
    expect(resolveFee({ listed: null, read: { kind: "unread", why: "rpc" }, dex: "raydium", candles: [], solUsd })).toEqual({
      facts: assumed,
      notes: [{ level: "warn", code: SILENT_FEE_NOTE, text: "The fee is an assumption of 25 bps. Solana did not answer, so the pool's fee could not be read." }],
    });
    expect(warning("unknown_program", "raydium-clmm")).toEqual([
      { level: "warn", code: "pool_fee", text: "The fee is an assumption of 25 bps. GeckoStrategy does not read the fee of a raydium-clmm pool yet." },
    ]);
    expect(warning("account", "meteora-damm-v2")).toEqual([
      { level: "warn", code: "pool_fee", text: "The fee is an assumption of 25 bps. The pool's accounts on Solana are not what GeckoStrategy expects of a meteora-damm-v2 pool, so its fee could not be read." },
    ]);
    expect(feeText(assumed)).toBe("fee 0.25%, assumed");
  });
});
