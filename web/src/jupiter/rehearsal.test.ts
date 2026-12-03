import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import { USDC_MINT } from "../../../src/core/jupiter";
import type { SimulationOutcome } from "../../../src/core/solana";
import { jupiterRoutes } from "../../../src/server/jupiter";
import { REAL_FAILED_DEPOSIT } from "../../../src/server/solanaFixtures";
import { base64Of, transferChecked, txOf } from "./fakeTx";
import { JupiterFailure, jupiterApi, signIn, ticketFor, type Market, type Signer } from "./live";
import { rehearse, simulateVia } from "./rehearsal";

const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const NOW = Date.parse("2026-12-02T00:00:00Z");
const TRIGGER = "https://api.jup.ag/trigger/v2";
const market: Market = { mint: WIF, tokenUsd: 2, solUsd: 150 };
const usd10 = { amount: 10, currency: "USD" } as const;

/** The test wallet, whose real deposit the capture is of. */
const WALLET = "GeB73Lo552rhaTXRhVde4ENHhcxpsQKx3qDcxQH8PwAa";
/** What the server makes of that capture (src/server/solana.test.ts checks how). */
const OUTCOME: SimulationOutcome = {
  result: "would_fail",
  error: "AccountNotFound",
  explanation: "This wallet holds no SOL, so it cannot pay the network fee. It holds 0 USDC, and the order needs 10 USDC.",
  computeUnits: 0,
  fee: null,
  slot: 476916792,
  logs: [],
};

/** Stands in for the wallet: hands back what it was given, and records each ask. */
function walletStub() {
  const asked: string[] = [];
  const signer: Signer = {
    signMessage: async () => {
      asked.push("message");
      return { signature: new Uint8Array(64).fill(7) };
    },
    signTransaction: async (tx) => {
      asked.push("transaction");
      return tx;
    },
  };
  return { signer, asked };
}

/**
 * The server in rehearsal mode on a Jupiter stand-in: sign-in, vault and craft answer; an order route fails the test
 * the moment it is reached. The Solana route stands in too, recording what it is given: the real one proves the payer's
 * signature before asking the chain, which this wallet stand-in cannot produce.
 */
function rehearsal(deposit: { readonly transaction: string; readonly requestId: string; readonly receiverAddress: string; readonly inputTokenAccount: string }, rpcDown = false) {
  const jupiterUrls: string[] = [];
  const jupiterFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input);
      jupiterUrls.push(url);
      if (url.includes("/orders/")) throw new Error(`rehearsal reached ${url}, which places orders`);
      if (url.endsWith("/auth/challenge")) return Response.json({ type: "message", challenge: "Sign this message" });
      if (url.endsWith("/auth/verify")) return Response.json({ accessToken: "jwt", expiresAt: "2026-12-02T00:15:00.000Z" });
      if (url.endsWith("/vault")) return Response.json({ userPubkey: WALLET, vaultPubkey: deposit.receiverAddress });
      if (url.endsWith("/deposit/craft")) return Response.json({ ...deposit, outputTokenAccount: undefined });
      throw new Error(`no reply for ${url}`);
    },
    { preconnect: () => {} },
  );
  const simulated: string[] = [];
  const solana = new Hono().post("/simulate", async (c) => {
    simulated.push(z.object({ transaction: z.string() }).parse(await c.req.json()).transaction);
    return rpcDown ? c.json({ code: "upstream", message: "Solana could not be reached: socket closed" }, 502) : c.json(OUTCOME);
  });
  const jupiter = jupiterRoutes({ mode: "rehearsal", apiKey: "k", fetch: jupiterFetch });
  return {
    jupiterUrls,
    simulated,
    api: jupiterApi((url, init) => Promise.resolve(jupiter.request(url, init)), ""),
    simulate: simulateVia((url, init) => Promise.resolve(solana.request(url, init)), ""),
  };
}

describe("rehearse", () => {
  const deposit = { transaction: REAL_FAILED_DEPOSIT.transaction, requestId: "req-1", receiverAddress: "AggZbJRRxQ99aFq9PAGCy9L6mMJsYRZP8cxuFVtYS5gi", inputTokenAccount: "6BfLShQpsn7W4u3jikcEwVVdKbPN76QAS689kd8LWciQ" };
  const ticket = () => ticketFor({ kind: "limit_buy", entry: { usd: 1.5, op: "touch" } }, usd10, market, NOW);

  test("signs in, crafts, checks, has the wallet sign once and simulates, and never reaches an order route", async () => {
    const { api, simulate, jupiterUrls, simulated } = rehearsal(deposit);
    const { signer, asked } = walletStub();
    const steps: string[] = [];
    const session = await signIn(api, signer, WALLET);
    const done = await rehearse({ api, signer, address: WALLET, token: session.accessToken, onStep: (s) => steps.push(s) }, ticket(), simulate);

    expect(done.outcome).toEqual(OUTCOME);
    expect(done.checked).toMatch(/^It moves 10 USDC into the order's account in Jupiter's vault, and pays at most [0-9.]+ SOL for accounts it may create and [0-9.]+ SOL as priority fee besides the network fee\.$/);
    expect(done.crafted.requestId).toBe("req-1");
    expect(asked).toEqual(["message", "transaction"]);
    expect(steps).toEqual(["Opening your Jupiter vault", "Preparing the deposit", "Checking the deposit", "Approve the deposit", "Simulating on Solana"]);
    // Jupiter is asked for the challenge, the verify, the vault and the craft, in that order, and for nothing else.
    expect(jupiterUrls.map((u) => u.slice(TRIGGER.length))).toEqual(["/auth/challenge", "/auth/verify", "/vault", "/deposit/craft"]);
    // What Solana is given is the deposit as the wallet handed it back.
    expect(simulated).toEqual([deposit.transaction]);
  });

  test("a deposit the reader refuses never reaches the wallet or Solana", async () => {
    const VAULT_TOKENS = "6BfLShQpsn7W4u3jikcEwVVdKbPN76QAS689kd8LWciQ";
    // The same order, but the crafted transfer would move 1,000 USDC where the order is for 10.
    const tampered = base64Of(txOf(WALLET, [transferChecked(VAULT_TOKENS, USDC_MINT, VAULT_TOKENS, WALLET, 1_000_000_000n)]));
    const { api, simulate, simulated } = rehearsal({ ...deposit, transaction: tampered, inputTokenAccount: VAULT_TOKENS });
    const { signer, asked } = walletStub();
    const session = await signIn(api, signer, WALLET);
    const error = await rehearse({ api, signer, address: WALLET, token: session.accessToken, onStep: () => {} }, ticket(), simulate).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JupiterFailure);
    expect(error instanceof JupiterFailure ? error.code : null).toBe("unsafe");
    // Signing in to Jupiter is a message signature, so that one ask is the challenge and nothing else.
    expect(asked).toEqual(["message"]);
    expect(simulated).toEqual([]);
  });

  test("when Solana cannot answer the rehearsal fails with the server's reason, and nothing pretends it ran", async () => {
    const { api, simulate } = rehearsal(deposit, true);
    const { signer } = walletStub();
    const session = await signIn(api, signer, WALLET);
    const error = await rehearse({ api, signer, address: WALLET, token: session.accessToken, onStep: () => {} }, ticket(), simulate).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JupiterFailure);
    expect(error instanceof JupiterFailure ? [error.code, error.status, error.message] : null).toEqual(["upstream", 502, "Solana could not be reached: socket closed"]);
  });
});
