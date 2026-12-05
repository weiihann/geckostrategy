// Bundles real CoinGecko data for the browser demo into web/src/data/demo/data/: the main tokens with 180 days of
// hourly USD candles, the search noise each symbol attracts, the SOL price for SOL-sized buys, and one PumpSwap
// launch with the depth its own trades showed near launch. Each main pool's fee is read from its program on Solana, keyless.
// A rerun with the same --as-of reads every page from the cache.
// Usage: bun run scripts/demo-data.ts [--as-of <ISO instant>] [--max-credits 600]
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { openClient } from "../src/ingest/client";
import { readApiKey } from "../src/ingest/config";
import { allTrades, poolAddress, poolOhlcvBetween, searchPools, tokenAddress, tokenDetail, tokenPools } from "../src/ingest/coingecko";
import type { Candle, PoolAddress, SearchPool, TokenAddress, TokenDetail, Trade } from "../src/ingest/coingecko";
import { fitPoolDepth } from "../src/engine";
import { log } from "../src/ingest/log";
import { poolDetail } from "../src/ingest/pool";
import type { PoolInfo, TokenCandidate, TokenInfo } from "../src/core/result";
import { feeReader } from "../src/server/fees";
import { PUBLIC_MAINNET_RPC, solanaRpc } from "../src/server/solana";
import { openSavedStore } from "../src/server/store";

const OUT = "web/src/data/demo/data";
const FILES_TS = "web/src/data/demo/files.ts";
const DB_PATH = "data/coingecko.sqlite";
const HOUR = 3_600;
const DAY = 86_400;
const HOUR_MS = HOUR * 1000;
/** Days of history per main token. HISTORY_PAGES pages of 1000 hourly candles reach 250 days. */
const HISTORY_DAYS = 180;
const HISTORY_PAGES = 6;
const NOISE_PER_SYMBOL = 4;
/** A pool shallower than this cannot fill the default $1,000 order, so the demo leaves the token out. */
const MIN_MAIN_LIQUIDITY_USD = 100_000;
/**
 * Every bundled token is pinned by mint, because a search ranked by volume or reserve can put an imitation that
 * reuses the symbol first. WIF, BONK, POPCAT and JUP are the tokens the examples name. PUMP ran 5.5x into 4 Oct 2026
 * and fell 64% by 21 Nov; BOME ran 3.1x into 21 Aug and fell 63% by 24 Nov, the two largest run-and-collapse cycles
 * of the 180-day window among sixteen memecoins screened on daily candles. TSLAx is Backed's tokenized Tesla share,
 * CoinGecko's `tesla-xstock`. Each mint matches the `coingecko_coin_id` on its CoinGecko token page.
 */
const MAIN_TOKENS = [
  { symbol: "WIF", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "POPCAT", mint: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr" },
  { symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { symbol: "PUMP", mint: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn" },
  { symbol: "BOME", mint: "ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82" },
  { symbol: "TSLAx", mint: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB" },
] as const;
const WSOL = tokenAddress.parse("So11111111111111111111111111111111111111112");
const SOL_FILE = "sol";

const args = parseArgs(process.argv.slice(2));
const asOfMs = Math.floor((args.asOf ?? Date.now()) / HOUR_MS) * HOUR_MS;
const asOf = asOfMs / 1000;
const historyFrom = asOf - HISTORY_DAYS * DAY;

const client = openClient({ dbPath: DB_PATH, apiKey: readApiKey(process.env), maxCredits: args.maxCredits });
const fees = feeReader({ rpc: solanaRpc(PUBLIC_MAINNET_RPC), store: openSavedStore(":memory:") });
mkdirSync(OUT, { recursive: true });
// A token that drops out of a later run must not leave its candles behind.
for (const name of readdirSync(OUT)) if (name.endsWith(".json")) unlinkSync(`${OUT}/${name}`);

/** `[hours after t0, open, high, low, close, volume]`, prices divided by `scale`. */
type PackedCandle = [number, number, number, number, number, number];

interface CandleFile {
  t0: number;
  scale: number;
  candles: PackedCandle[];
}

interface SupplyFile {
  circulating: number | null;
  total: number | null;
}

/** A search hit on disk. `supply` rides along so a market-cap level can be drawn as a price before a run. */
type CandidateFile = TokenCandidate & { supply: SupplyFile };

interface TokenFile {
  id: string;
  info: TokenInfo;
  noise: CandidateFile[];
  /** The launch token's depth near launch, which prices its fills instead of today's reserve. */
  depth?: DepthFile;
}

/**
 * A depth fitted from the launch pool's trades in [from, to) unix ms, with six significant digits so the bundle stays
 * small, or the reason the fit refused.
 */
type DepthFile = {
  trades: number;
  from: number;
  to: number;
} & ({ depthUsd: number; refused: null } | { depthUsd: null; refused: string });

function parseArgs(argv: readonly string[]): { asOf: number | undefined; maxCredits: number } {
  let asOf: number | undefined;
  let maxCredits = 600;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--as-of") {
      asOf = Date.parse(value);
      if (!Number.isFinite(asOf)) throw new Error(`--as-of needs an ISO instant, got "${value}"`);
    } else if (flag === "--max-credits") {
      maxCredits = Number(value);
    } else {
      throw new Error(`Unknown argument "${flag}"`);
    }
    i++;
  }
  return { asOf, maxCredits };
}

const bare = (symbol: string) => symbol.replace(/^\$/, "").toUpperCase();
const fileId = (symbol: string) => bare(symbol).toLowerCase().replace(/[^a-z0-9]/g, "");
const sig = (x: number, digits: number) => Number(x.toPrecision(digits));
const byLiquidity = <T extends { reserveUsd: number | null }>(rows: readonly T[]) =>
  [...rows].sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1));

/** Five significant digits on prices and three on volume; the scale keeps a sub-cent token from printing 0.0000061234. */
function packCandles(candles: readonly Candle[]): CandleFile {
  if (candles.length === 0) return { t0: 0, scale: 1, candles: [] };
  const t0 = candles[0]![0];
  const lowest = Math.min(...candles.map((c) => c[3]));
  const scale = 10 ** Math.floor(Math.log10(lowest));
  const packed = candles.map(([t, o, h, l, c, v]): PackedCandle => {
    const hour = (t - t0) / HOUR;
    if (!Number.isInteger(hour)) throw new Error(`Candle at ${t} is not on the hour grid after ${t0}`);
    return [hour, sig(o / scale, 5), sig(h / scale, 5), sig(l / scale, 5), sig(c / scale, 5), sig(v, 3)];
  });
  return { t0, scale, candles: packed };
}

const written: { name: string; bytes: number }[] = [];
async function writeJson(name: string, value: unknown): Promise<void> {
  const bytes = await Bun.write(`${OUT}/${name}.json`, JSON.stringify(value));
  written.push({ name, bytes });
}

const details = new Map<TokenAddress, TokenDetail>();
async function detailOf(token: TokenAddress): Promise<TokenDetail | null> {
  const hit = details.get(token);
  if (hit) return hit;
  const r = await tokenDetail(client, { token });
  if (r.kind === "error") {
    log("demo.token_failed", { token, status: r.status });
    return null;
  }
  details.set(token, r.data);
  return r.data;
}

const supplyOf = (token: TokenDetail): SupplyFile => ({ circulating: null, total: token.totalSupply });

/** The pinned mint's deepest pool where it is the base token, from the token's own pool list, plus the search answer for the picker's noise. */
async function resolveMint(symbol: string, mint: TokenAddress): Promise<{ rows: readonly SearchPool[]; row: SearchPool; token: TokenDetail }> {
  const search = await searchPools(client, { query: symbol });
  if (search.kind === "error") throw new Error(`Search for ${symbol} failed with status ${search.status}`);
  const own = await tokenPools(client, { token: mint });
  if (own.kind === "error") throw new Error(`Pools of ${mint} failed with status ${own.status}`);
  const row = byLiquidity(own.data.filter((p) => p.baseToken === mint))[0];
  if (!row) throw new Error(`${symbol} has no pool where it is the base token`);
  const token = await detailOf(mint);
  if (!token) throw new Error(`No token page for ${mint}`);
  if (bare(token.symbol) !== bare(symbol)) throw new Error(`${mint} is ${token.symbol} on CoinGecko, not ${symbol}`);
  return { rows: search.data, row, token };
}

const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** A window holding fewer than this many trades widens to the next, up to six hours. */
const MIN_FIT_TRADES = 30;
/** How far after creation the depth fit reads, narrowest first. */
const DEPTH_WINDOWS_MS = [10 * 60_000, HOUR_MS, 6 * HOUR_MS];

/**
 * The pool's depth fitted with the engine's own fit on its trades just after creation: the first 10 minutes, widened
 * to the first hour and then six only while fewer than 30 trades come back. The API answers the newest 300 trades of
 * a window, so on a busy launch a wide first read would hold only the end of the window, after the opening pump;
 * reading narrow first keeps the fit near the at-launch buy. The reserve CoinGecko reports for a minutes-old pool is
 * often under $1 while the pool trades tens of thousands of dollars, so nothing here reads it. The window never reads
 * past the bundle's as-of hour. The SOL price is the median of each trade's USD volume over its SOL leg.
 */
async function launchDepth(pool: PoolAddress, createdAt: number): Promise<DepthFile> {
  let window = { from: createdAt, to: createdAt };
  let trades: Trade[] = [];
  for (const span of DEPTH_WINDOWS_MS) {
    window = { from: createdAt, to: Math.min(createdAt + span, asOfMs) };
    const r = await allTrades(client, { pool, from: window.from, to: window.to, maxPages: 1 });
    if (r.kind === "error") throw new Error(`Trades of ${pool} failed with status ${r.status}`);
    trades = r.data.items;
    if (trades.length >= MIN_FIT_TRADES || window.to === asOfMs) break;
  }
  const base = { trades: trades.length, ...window };
  const usdPerSol = median(trades.map((t) => t.volumeUsd / (t.kind === "buy" ? t.fromAmount : t.toAmount)).filter((x) => Number.isFinite(x) && x > 0));
  if (usdPerSol === undefined) {
    return { ...base, depthUsd: null, refused: `${trades.length === 0 ? "No" : "No priced"} trades in the six hours after launch to fit the pool's depth.` };
  }
  const fit = fitPoolDepth(trades, usdPerSol);
  return fit.ok ? { ...base, depthUsd: sig(fit.depthUsd, 6), refused: null } : { ...base, depthUsd: null, refused: fit.reason };
}

function candidateOf(row: SearchPool, token: TokenDetail): CandidateFile {
  return {
    address: token.token,
    symbol: bare(token.symbol),
    name: token.name,
    image: token.image,
    priceUsd: token.priceUsd,
    supply: supplyOf(token),
    pool: {
      address: row.pool,
      name: row.name,
      dex: row.dex,
      liquidityUsd: row.reserveUsd,
      // Not fetched for a near-miss pool: the bundle has no candles for it, so nothing ever prices from it.
      fee: null,
      createdAt: row.createdAt,
    },
  };
}

/** The other tokens the search for this symbol returns, deepest first: what the real API mixes in next to the token. */
async function noiseFor(rows: readonly SearchPool[], main: TokenAddress): Promise<CandidateFile[]> {
  const out: CandidateFile[] = [];
  for (const row of byLiquidity(rows)) {
    if (row.baseToken === main || out.some((c) => c.address === row.baseToken)) continue;
    const token = await detailOf(row.baseToken);
    if (token) out.push(candidateOf(row, token));
    if (out.length >= NOISE_PER_SYMBOL) break;
  }
  return out;
}

/** Hourly USD candles up to the as-of hour. A walk that stopped early is an error, never a shorter bundle. */
async function hourly(pool: PoolAddress, from: number, maxPages: number): Promise<Candle[]> {
  const r = await poolOhlcvBetween(client, { pool, timeframe: "hour", currency: "usd", from, to: asOf, maxPages });
  if (r.kind === "error") throw new Error(`Hourly candles for ${pool} failed with status ${r.status}`);
  if (!r.data.complete) throw new Error(`Hourly candles for ${pool} stopped early at ${r.data.candles.length} candles`);
  return r.data.candles;
}

async function poolInfoOf(pool: PoolAddress, searchName: string | null): Promise<PoolInfo> {
  const r = await poolDetail(client, { pool, name: searchName });
  if (r.kind === "error") throw new Error(`Pool ${pool} failed with status ${r.status}`);
  // CoinGecko lists no fee for a Solana pool, so the pool's own program on Solana says it. A read that fails leaves null, and the demo says the fee is an assumption.
  const read = await fees.read(pool);
  return { ...r.data.info, fee: read.kind === "read" ? read.fee : null };
}

const tokens: TokenFile[] = [];
const ids = new Set<string>();

/** Bundles one token: its info, the noise its symbol attracts, and a candle file from `from` to the as-of hour. */
async function addToken(args: {
  pool: PoolAddress;
  /** The name the search returned, which is the one the trader will have seen. */
  searchName: string | null;
  token: TokenDetail;
  /** Search results for the symbol, read for near-miss tokens. Empty for a launch too new to be indexed. */
  noiseRows: readonly SearchPool[];
  from: number;
  maxPages: number;
}): Promise<void> {
  const pool = await poolInfoOf(args.pool, args.searchName);
  const candles = await hourly(args.pool, args.from, args.maxPages);
  if (candles.length === 0) throw new Error(`${args.token.symbol}: no hourly candles`);
  const id = fileId(args.token.symbol) || args.token.token.slice(0, 4).toLowerCase();
  if (ids.has(id)) throw new Error(`File id ${id} is taken twice`);
  ids.add(id);
  const info: TokenInfo = {
    address: args.token.token,
    symbol: bare(args.token.symbol),
    name: args.token.name,
    image: args.token.image,
    priceUsd: args.token.priceUsd,
    marketCapUsd: args.token.marketCapUsd,
    supply: supplyOf(args.token),
    pool,
  };
  const noise = await noiseFor(args.noiseRows, args.token.token);
  tokens.push({ id, info, noise });
  await writeJson(id, packCandles(candles));
  log("demo.token", { symbol: info.symbol, pool: pool.name, liquidityUsd: pool.liquidityUsd, feeBps: pool.fee?.bps ?? null, feeSource: pool.fee?.source ?? null, candles: candles.length, noise: noise.length, credits: client.credits });
}

for (const { symbol, mint } of MAIN_TOKENS) {
  const { rows, row, token } = await resolveMint(symbol, tokenAddress.parse(mint));
  if ((row.reserveUsd ?? 0) < MIN_MAIN_LIQUIDITY_USD) throw new Error(`${symbol}'s deepest pool holds under $${MIN_MAIN_LIQUIDITY_USD}`);
  await addToken({ pool: row.pool, searchName: row.name, token, noiseRows: rows, from: historyFrom, maxPages: HISTORY_PAGES });
}

{
  let solPool: SearchPool | undefined;
  for (const query of ["SOL", "wSOL"]) {
    const r = await searchPools(client, { query });
    if (r.kind === "error") throw new Error(`Search for ${query} failed with status ${r.status}`);
    solPool = byLiquidity(r.data).find((row) => row.baseToken === WSOL && (row.reserveUsd ?? 0) >= MIN_MAIN_LIQUIDITY_USD);
    if (solPool) break;
  }
  if (!solPool) throw new Error("No deep wSOL pool found for the SOL price");
  const candles = await hourly(solPool.pool, historyFrom, HISTORY_PAGES);
  const sol = await detailOf(WSOL);
  // A pool where wSOL is the quote token would price the other token. The close must sit near the spot price.
  const last = candles.at(-1)?.[4] ?? 0;
  if (!sol?.priceUsd || last < sol.priceUsd / 2 || last > sol.priceUsd * 2) {
    throw new Error(`${solPool.name} closed at ${last} against a SOL spot of ${sol?.priceUsd}`);
  }
  await writeJson(SOL_FILE, packCandles(candles));
  log("demo.sol", { pool: solPool.name, liquidityUsd: solPool.reserveUsd, candles: candles.length, last, spot: sol.priceUsd });
}

// XTEN's PumpSwap pool backs "buy at launch, sell after N hours": a launch with at least 10 hourly candles and no
// candle spanning more than 3x. Many PumpSwap pools open on a seed trade thousands of times off the price a minute
// later, and the example should not lean on one. It is pinned like every other bundled token. Its fills are priced on
// the depth its own trades show near launch, not on the reserve left today.
const LAUNCH_POOL = poolAddress.parse("5ZCfGjewRrmMQSgpSQz7vdL1ADnb9RMF1dow77TiXYuJ");
{
  const detail = await poolDetail(client, { pool: LAUNCH_POOL });
  if (detail.kind === "error") throw new Error(`Pool ${LAUNCH_POOL} failed with status ${detail.status}`);
  const { info: pool, baseToken } = detail.data;
  if (pool.createdAt === null) throw new Error(`Pool ${LAUNCH_POOL} has no creation time`);
  const token = await detailOf(baseToken);
  if (!token) throw new Error(`No token page for ${baseToken}`);
  const id = fileId(token.symbol) || token.token.slice(0, 4).toLowerCase();
  if (ids.has(id)) throw new Error(`File id ${id} is taken twice`);
  ids.add(id);
  const candles = await hourly(LAUNCH_POOL, Math.floor(pool.createdAt / HOUR_MS) * HOUR, 2);
  const depth = await launchDepth(LAUNCH_POOL, pool.createdAt);
  tokens.push({
    id,
    info: {
      address: token.token,
      symbol: bare(token.symbol),
      name: token.name,
      image: token.image,
      priceUsd: token.priceUsd,
      marketCapUsd: token.marketCapUsd,
      supply: supplyOf(token),
      pool,
    },
    noise: [],
    depth,
  });
  await writeJson(id, packCandles(candles));
  log("demo.launch", { symbol: bare(token.symbol), pool: pool.name, depth, candles: candles.length, credits: client.credits });
}

const candleIds = [SOL_FILE, ...tokens.map((t) => t.id)].sort();
await Bun.write(
  FILES_TS,
  [
    "// Written by scripts/demo-data.ts after every run. Do not edit: rerun the script.",
    "/** One lazy loader per candle file in ./data, so a run loads only the token it needs. */",
    "export const candleFiles: Readonly<Record<string, () => Promise<unknown>>> = {",
    ...candleIds.map((id) => `  ${id}: () => import("./data/${id}.json"),`),
    "};",
    "",
  ].join("\n"),
);
await writeJson("tokens", tokens);
await writeJson("manifest", {
  fetchedAt: new Date().toISOString(),
  asOf: asOfMs,
  historyDays: HISTORY_DAYS,
  tokens: tokens.map((t) => ({ id: t.id, symbol: t.info.symbol })),
  sol: SOL_FILE,
  credits: client.credits,
});

const totalBytes = written.reduce((sum, f) => sum + f.bytes, 0);
const summary = {
  asOf: new Date(asOfMs).toISOString(),
  tokens: tokens.map((t) => `${t.info.symbol} ${t.info.pool.name} $${Math.round(t.info.pool.liquidityUsd ?? 0)}`),
  files: written.map((f) => `${f.name}.json ${Math.round(f.bytes / 1024)} KB`),
  totalBytes,
  credits: client.credits,
};
log("demo.done", summary);
console.log(JSON.stringify(summary, null, 1));
client.close();
if (totalBytes > 2 * 1024 * 1024) throw new Error(`Bundle is ${totalBytes} bytes, over the 2 MB budget`);
