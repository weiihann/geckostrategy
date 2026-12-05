import { describe, expect, test } from "bun:test";
import type { PoolInfo } from "./result";
import { feeShown, feeText } from "./fee";

const pool = (address: string, fee: PoolInfo["fee"]): PoolInfo => ({ address, name: "pool", dex: "dex", liquidityUsd: 1, fee, createdAt: null });
const read = { bps: 205, source: "Raydium CPMM, config 2", asOf: 477_816_686 };

describe("the fee the token card shows", () => {
  test("is the run's fee while the pool selected is the one the run priced", () => {
    expect(feeShown(pool("A", read), pool("A", null))).toEqual(read);
  });

  test("is the pool's own fee, which a search leaves unread, once another pool is picked", () => {
    // A trader who picks another pool must not see the old run's fee against it.
    expect(feeShown(pool("A", read), pool("B", null))).toBeNull();
  });

  test("is the pool's own fee before any run has priced a pool", () => {
    expect(feeShown(null, pool("A", null))).toBeNull();
    expect(feeShown(undefined, pool("A", null))).toBeNull();
  });
});

describe("the fee on one line", () => {
  test("names where a read fee came from, and says when one is only assumed", () => {
    expect(feeText(read)).toBe("fee 2.05% from Raydium CPMM, config 2");
    expect(feeText({ bps: 25, source: "default", asOf: null })).toBe("fee 0.25%, assumed");
  });
});
