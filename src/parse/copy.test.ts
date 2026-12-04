import { describe, expect, test } from "bun:test";
import { isWalletAddress, parseCopy } from "./copy";

const WALLET = "CgeUtd1oycfGZHGgYetT7uB1S1mjRNjN2RJHozRNmVVr";

describe("the Copy keyword", () => {
  test("copy and an address names the wallet", () => {
    expect(parseCopy(`Copy ${WALLET}`)).toBe(WALLET);
    expect(parseCopy(`  copy ${WALLET}.  `)).toBe(WALLET);
  });

  test("anything else is not a Copy idea", () => {
    expect(parseCopy("copy the top trader")).toBeNull();
    expect(parseCopy(`Copy ${WALLET} over the last 30 days`)).toBeNull();
    expect(parseCopy(`Copy 0${WALLET.slice(1)}`)).toBeNull();
    expect(parseCopy(`Copy ${WALLET.slice(0, 30)}`)).toBeNull();
    expect(parseCopy("Buy WIF when it hits $0.12")).toBeNull();
    expect(parseCopy("")).toBeNull();
  });

  test("a Solana address is base58 and 32 to 44 characters", () => {
    expect(isWalletAddress(WALLET)).toBe(true);
    expect(isWalletAddress("0".repeat(44))).toBe(false);
    expect(isWalletAddress("I".repeat(44))).toBe(false);
    expect(isWalletAddress(WALLET.slice(0, 31))).toBe(false);
  });
});
