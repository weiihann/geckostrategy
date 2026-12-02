import type { PoolInfo } from "../core/result";
import type { CoinGeckoGet, GetOptions } from "./client";
import { poolComposition, type ApiResult, type PoolAddress, type TokenAddress } from "./coingecko";

/** One pool as the run and the bundle describe it: its fee, creation time and reserve now, and the token it trades. */
export interface PoolDetail {
  readonly info: PoolInfo;
  readonly baseToken: TokenAddress;
}

/**
 * Pool detail with composition. `name` overrides CoinGecko's pool name, for the name a search showed the trader. The
 * fee arrives as a percent, and 0.25 * 100 is not exactly 25 in floating point, so bps keep six significant digits.
 */
export async function poolDetail(
  client: CoinGeckoGet,
  args: { pool: PoolAddress; name?: string | null },
  options: GetOptions = {},
): Promise<ApiResult<PoolDetail>> {
  const r = await poolComposition(client, { pool: args.pool }, options);
  if (r.kind === "error") return r;
  const p = r.data;
  return {
    kind: "ok",
    data: {
      baseToken: p.baseToken,
      info: {
        address: p.pool,
        name: args.name ?? p.name ?? p.pool,
        dex: p.dex,
        liquidityUsd: p.reserveUsd,
        feeBps: p.feePercent === null ? null : Number((p.feePercent * 100).toPrecision(6)),
        createdAt: p.createdAt,
      },
    },
  };
}
