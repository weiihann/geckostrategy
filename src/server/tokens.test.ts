import { describe, expect, test } from "bun:test";
import { fixtureDeps, searchPoolData, tokenData } from "./fixture";
import { searchTokens } from "./tokens";

const WIF = "W".repeat(43);
const WIFE = "E".repeat(43);
const SOL = "S".repeat(43);
const THIN_WIF_POOL = "A".repeat(43);
const DEEP_WIF_POOL = "B".repeat(43);
const SOL_QUOTED_POOL = "C".repeat(43);
const WIFE_POOL = "D".repeat(43);
const T0 = Date.UTC(2026, 0, 1);

function deps() {
  return fixtureDeps((url) => {
    const path = url.pathname.replace("/api/v3/onchain", "");
    if (path === "/search/pools") {
      // The search matches pool names, so it shows WIF only through a thin pool, next to a deeper look-alike.
      return {
        data: [
          searchPoolData({ pool: WIFE_POOL, token: WIFE, name: "WIFE / SOL", reserveUsd: "9000000", createdAt: T0 }),
          searchPoolData({ pool: THIN_WIF_POOL, token: WIF, name: "$WIF / USDT", reserveUsd: "100", createdAt: T0 }),
        ],
      };
    }
    if (path.startsWith("/networks/solana/tokens/multi/")) {
      return {
        data: [
          tokenData({ token: WIFE, symbol: "WIFE", name: "Wife", supply: "1000" }),
          tokenData({ token: WIF, symbol: "$WIF", name: "dogwifhat", supply: "998000000" }),
        ],
      };
    }
    if (path === `/networks/solana/tokens/${WIF}/pools`) {
      return {
        data: [
          // WIF is the quote here, so this pool prices SOL, however deep it is.
          searchPoolData({ pool: SOL_QUOTED_POOL, token: SOL, name: "SOL / $WIF", reserveUsd: "50000000", createdAt: T0 }),
          searchPoolData({ pool: DEEP_WIF_POOL, token: WIF, name: "$WIF / SOL", reserveUsd: "5000000", createdAt: T0 }),
          searchPoolData({ pool: THIN_WIF_POOL, token: WIF, name: "$WIF / USDT", reserveUsd: "100", createdAt: T0 }),
        ],
      };
    }
    if (path === `/networks/solana/tokens/${WIFE}/pools`) return { data: [searchPoolData({ pool: WIFE_POOL, token: WIFE, name: "WIFE / SOL", reserveUsd: "9000000", createdAt: T0 })] };
    if (path === `/networks/solana/tokens/${WIF}`) return { data: tokenData({ token: WIF, symbol: "$WIF", name: "dogwifhat", supply: "998000000" }) };
    return null;
  }, T0);
}

describe("token search", () => {
  test("an exact symbol comes first, $ ignored, priced from the token's own deepest pool where it is the base", async () => {
    const found = await searchTokens(deps(), "$wif");
    expect(found.map(({ candidate: c }) => [c.symbol, c.pool.address])).toEqual([
      ["WIF", DEEP_WIF_POOL],
      ["WIFE", WIFE_POOL],
    ]);
  });

  test("a token CoinGecko lists as a coin ranks above an unlisted look-alike with a deeper reported reserve", async () => {
    const REAL = "R".repeat(43);
    const FAKE = "F".repeat(43);
    const realPool = searchPoolData({ pool: "G".repeat(43), token: REAL, name: "POPCAT / SOL", reserveUsd: "2300000", createdAt: T0 });
    const fakePool = searchPoolData({ pool: "H".repeat(43), token: FAKE, name: "POPCAT / USDC", reserveUsd: "212000000", createdAt: T0 });
    const found = await searchTokens(
      fixtureDeps((url) => {
        const path = url.pathname.replace("/api/v3/onchain", "");
        if (path === "/search/pools") return { data: [fakePool, realPool] };
        if (path.startsWith("/networks/solana/tokens/multi/")) {
          return {
            data: [
              tokenData({ token: FAKE, symbol: "POPCAT", name: "POPCAT", supply: "1000" }),
              tokenData({ token: REAL, symbol: "POPCAT", name: "POPCAT", supply: "980000000", coinId: "popcat" }),
            ],
          };
        }
        if (path === `/networks/solana/tokens/${REAL}/pools`) return { data: [realPool] };
        if (path === `/networks/solana/tokens/${FAKE}/pools`) return { data: [fakePool] };
        return null;
      }, T0),
      "POPCAT",
    );
    expect(found.map((h) => [h.candidate.address, h.listed])).toEqual([
      [REAL, true],
      [FAKE, false],
    ]);
  });

  test("a mint resolves to that token alone", async () => {
    const found = await searchTokens(deps(), WIF);
    expect(found.map(({ candidate: c }) => [c.address, c.pool.address])).toEqual([[WIF, DEEP_WIF_POOL]]);
  });
});
