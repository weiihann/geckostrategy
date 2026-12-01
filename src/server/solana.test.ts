import { describe, expect, test } from "bun:test";
import { Keypair } from "@solana/web3.js";
import { memoText, readSolanaConfig } from "./solana";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}

describe("solana config", () => {
  test("a base58 secret key becomes the same keypair", async () => {
    const keypair = await Keypair.generate();
    const config = await readSolanaConfig({ SOLANA_PAYER_SECRET_KEY: encodeBase58(keypair.secretKey) });
    expect(config.payer?.publicKey.toBase58()).toBe(keypair.publicKey.toBase58());
  });

  test("no payer when the key is blank, mainnet unless told otherwise", async () => {
    expect((await readSolanaConfig({})).payer).toBeNull();
    expect((await readSolanaConfig({})).network).toBe("mainnet-beta");
    expect((await readSolanaConfig({ SOLANA_NETWORK: "devnet" })).network).toBe("devnet-beta");
    await expect(readSolanaConfig({ SOLANA_PAYER_SECRET_KEY: "0OIl" })).rejects.toThrow();
  });

  test("memo text is stable so a verifier can match it", () => {
    expect(memoText("abc")).toBe("geckostrategy spec abc");
  });
});
