/**
 * Token search for the picker. Each candidate is one token, priced from its deepest Solana pool in the token's own
 * pool list: a search answer holds only the pools whose names match the query, so the deepest can be missing from it.
 * The survivorship check takes each peer's pool the same way.
 */
import type { TokenCandidate } from "../core/result";
import type { CoinGeckoGet } from "../ingest/client";
import { allTokenDetails, searchPools, tokenAddress, tokenDetail, tokenPools, type SearchPool, type TokenAddress, type TokenDetail } from "../ingest/coingecko";
import type { ServerDeps } from "./deps";
import { must } from "./market";
/** Search answers and token pages move slowly; ten minutes keeps typing cheap. */
const SEARCH_MAX_AGE_MS = 10 * 60_000;
/** Tokens whose own pool lists are read per search, one credit each. */
const MAX_CANDIDATES = 6;

const bare = (symbol: string) => symbol.trim().replace(/^\$/, "").toUpperCase();
const byLiquidity = (a: { reserveUsd: number | null }, b: { reserveUsd: number | null }) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1);

/**
 * The pool that prices a token: the deepest Solana pool where it is the base token. Null when it has none. Search
 * answers are cut to name matches, so the picker reads the token's own pool list for it.
 */
export async function deepestPool(api: CoinGeckoGet, token: TokenAddress): Promise<SearchPool | null> {
  const pools = must(await tokenPools(api, { token }, { maxAgeMs: SEARCH_MAX_AGE_MS }), "the token's pools");
  // A pool where the token is the quote prices the other token, so it never stands in for this one.
  return pools.filter((p) => p.baseToken === token).sort(byLiquidity)[0] ?? null;
}

/** A candidate, and whether CoinGecko lists its token as a coin rather than only as an on-chain token. */
export interface TokenHit {
  readonly candidate: TokenCandidate;
  readonly listed: boolean;
}

function hit(token: TokenDetail, pool: SearchPool): TokenHit {
  const candidate: TokenCandidate = {
    address: token.token,
    symbol: bare(token.symbol),
    name: token.name,
    image: token.image,
    priceUsd: token.priceUsd ?? pool.priceUsd,
    supply: { circulating: null, total: token.totalSupply },
    pool: {
      address: pool.pool,
      name: pool.name,
      dex: pool.dex,
      liquidityUsd: pool.reserveUsd,
      // The pool list carries no fee, and CoinGecko lists none for a Solana pool. A run reads it from the pool's own program and keeps it on its result.
      fee: null,
      createdAt: pool.createdAt,
    },
  };
  return { candidate, listed: token.coingeckoCoinId !== null };
}

/**
 * A mint resolves to its token. A symbol or name lists exact symbol matches first, a leading $ ignored, then tokens
 * CoinGecko lists as coins, then the deepest pools. An unlisted look-alike can report a reserve of hundreds of
 * millions from a price nobody trades at, so liquidity alone would rank it above the real token.
 */
export async function searchTokens(deps: ServerDeps, query: string): Promise<TokenHit[]> {
  const q = query.trim();
  if (q === "") return [];
  const mint = q.length >= 32 ? tokenAddress.safeParse(q) : null;
  if (mint?.success) {
    const token = await tokenDetail(deps.api, { token: mint.data }, { maxAgeMs: SEARCH_MAX_AGE_MS });
    if (token.kind === "error" && token.status === 404) return [];
    const detail = must(token, "the token");
    const pool = await deepestPool(deps.api, mint.data);
    return pool === null ? [] : [hit(detail, pool)];
  }

  const wanted = bare(q);
  const hits = must(await searchPools(deps.api, { query: q.replace(/^\$/, "") }, { maxAgeMs: SEARCH_MAX_AGE_MS }), "the pool search");
  const seen = new Map<TokenAddress, number>();
  for (const hit of hits) seen.set(hit.baseToken, Math.max(seen.get(hit.baseToken) ?? -1, hit.reserveUsd ?? -1));
  const details = must(await allTokenDetails(deps.api, { tokens: [...seen.keys()] }, { maxAgeMs: SEARCH_MAX_AGE_MS }), "the tokens");
  const rank = (t: TokenDetail) => (bare(t.symbol) === wanted ? 2 : 0) + (t.coingeckoCoinId === null ? 0 : 1);
  const picked = [...details.values()]
    .sort((a, b) => rank(b) - rank(a) || (seen.get(b.token) ?? -1) - (seen.get(a.token) ?? -1))
    .slice(0, MAX_CANDIDATES);
  const found = await Promise.all(picked.map(async (token) => ({ token, pool: await deepestPool(deps.api, token.token) })));
  return found
    .flatMap(({ token, pool }) => (pool === null ? [] : [{ rank: rank(token), hit: hit(token, pool) }]))
    .sort((a, b) => b.rank - a.rank || (b.hit.candidate.pool.liquidityUsd ?? -1) - (a.hit.candidate.pool.liquidityUsd ?? -1))
    .map((x) => x.hit);
}
