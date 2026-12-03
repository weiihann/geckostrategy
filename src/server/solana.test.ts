import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { Hono } from "hono";
import { z } from "zod";
import { USDC_MINT } from "../core/jupiter";
import { BalancesSchema, SimulationOutcomeSchema } from "../core/solana";
import { base64Of, solTransfer, tokenAccountOf, transferChecked, txOf } from "../../web/src/jupiter/fakeTx";
import { readTransaction, solanaRoutes } from "./solana";
import { createApp } from "./app";
import { fixtureDeps } from "./fixture";
import { DEFAULT_LIMITS } from "./limits";
import { FUNDED_ACCOUNT, REAL_BALANCES, REAL_EMPTY_BALANCES, REAL_FAILED_DEPOSIT, REAL_SUCCEEDED_TRANSFER, REAL_USDC_ACCOUNT } from "./solanaFixtures";

const DEST = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ONE_SOL = 1_000_000_000n;
/** What it costs to create one token account on mainnet. */
const TOKEN_ACCOUNT_RENT = 2_039_280n;
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** A test wallet: its key signs the transactions the tests post, as the drawer's wallet signs a deposit. */
const payer = await Keypair.generate();
const WALLET = payer.publicKey.toBase58();
async function signed(tx: VersionedTransaction): Promise<string> {
  await tx.sign([payer]);
  return base64Of(tx);
}

/** One JSON-RPC request as the route sends it. */
const RpcRequest = z.object({ method: z.string(), params: z.array(z.unknown()) });

interface Sent {
  readonly method: string;
  readonly params: readonly unknown[];
}

/**
 * The routes on a Solana that answers each method from `answers`. Every call is recorded, a method that could move
 * funds fails the test, and a method with no answer fails it too.
 */
function solana(answers: Record<string, unknown>) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const request = RpcRequest.parse(JSON.parse(String(init?.body)));
      sent.push({ method: request.method, params: request.params });
      if (/send/i.test(request.method)) throw new Error(`the route called ${request.method}, which moves funds`);
      const answer = answers[request.method];
      if (answer === undefined) throw new Error(`no answer for ${request.method}`);
      return Response.json(answer);
    },
    { preconnect: () => {} },
  );
  return { app: solanaRoutes({ rpcUrl: "https://rpc.test", fetch }), fetch, sent };
}

/** An SPL token account's 165 bytes: the mint, the owner, the amount, and the initialised state at 106. */
function tokenData(mint: string, owner: string, units: bigint): string {
  const bytes = new Uint8Array(165);
  bytes.set(new PublicKey(mint).toBytes(), 0);
  bytes.set(new PublicKey(owner).toBytes(), 32);
  new DataView(bytes.buffer).setBigUint64(64, units, true);
  bytes[106] = 1;
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}

/** The opcode of TransferChecked, the instruction a Jupiter deposit pays with. */
const TRANSFER_CHECKED = 12;

/** The real deposit's account states, with the wallet holding `sol` lamports and `usdc` of USDC in the account the deposit spends from. */
function funded(sol: bigint, usdc: bigint) {
  const deposit = readTransaction(REAL_FAILED_DEPOSIT.transaction);
  const spent = deposit?.instructions.find((ix) => ix.program === TOKEN_PROGRAM && ix.data[0] === TRANSFER_CHECKED)?.accounts[0];
  const source = spent === undefined || deposit === null ? -1 : deposit.keys.indexOf(spent);
  return REAL_FAILED_DEPOSIT.pre.result.value.map((account, i) => {
    if (i === 0) return { data: ["", "base64"], executable: false, lamports: Number(sol), owner: SYSTEM_PROGRAM, rentEpoch: 18446744073709552000, space: 0 };
    if (i === source) return { data: [tokenData(USDC_MINT, FUNDED_ACCOUNT, usdc), "base64"], executable: false, lamports: Number(TOKEN_ACCOUNT_RENT), owner: TOKEN_PROGRAM, rentEpoch: 18446744073709552000, space: 165 };
    return account;
  });
}

describe("simulate", () => {
  test("the test wallet's real signed deposit would fail, and the outcome says why from what the wallet holds", async () => {
    const { app, sent } = solana({ getMultipleAccounts: REAL_FAILED_DEPOSIT.pre, simulateTransaction: REAL_FAILED_DEPOSIT.simulated });
    const res = await app.request("/simulate", json({ transaction: REAL_FAILED_DEPOSIT.signedTransaction }));
    expect(res.status).toBe(200);
    expect(SimulationOutcomeSchema.parse(await res.json())).toEqual({
      result: "would_fail",
      error: "SignatureFailure",
      explanation: "This wallet holds no SOL, so it cannot pay the network fee. It holds 0 USDC, and the order needs 10 USDC.",
      computeUnits: 0,
      fee: null,
      slot: REAL_FAILED_DEPOSIT.simulated.result.context.slot,
      logs: [],
    });

    // The states are read first, then the very bytes the wallet signed go to Solana for the chain to run without checking signatures.
    const keys = readTransaction(REAL_FAILED_DEPOSIT.signedTransaction)?.keys;
    expect(keys).toHaveLength(13);
    expect(sent.map((s) => s.method)).toEqual(["getMultipleAccounts", "simulateTransaction"]);
    expect(sent[0]?.params).toEqual([keys, { encoding: "base64", commitment: "confirmed" }]);
    expect(sent[1]?.params).toEqual([
      REAL_FAILED_DEPOSIT.signedTransaction,
      { encoding: "base64", sigVerify: false, commitment: "confirmed", accounts: { addresses: keys, encoding: "base64" } },
    ]);
  });

  test("the same deposit with no signature is refused before Solana is asked", async () => {
    const { app, sent } = solana({});
    const res = await app.request("/simulate", json({ transaction: REAL_FAILED_DEPOSIT.transaction }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "invalid_request", message: "The wallet has not signed this deposit, so there is nothing to simulate." });
    expect(sent).toHaveLength(0);
  });

  test("a transaction Solana would land reports what each account gains or loses, and leaves out the rest", async () => {
    const transaction = await signed(txOf(WALLET, [solTransfer(WALLET, USDC_MINT, 500_000n)]));
    const { app, sent } = solana({ getMultipleAccounts: REAL_SUCCEEDED_TRANSFER.pre, simulateTransaction: REAL_SUCCEEDED_TRANSFER.simulated });
    const res = await app.request("/simulate", json({ transaction }));
    expect(res.status).toBe(200);
    // The payer loses the transfer and the fee Solana names; the mint gains the transfer; the System Program changes nothing.
    expect(await res.json()).toEqual({
      result: "would_succeed",
      changes: [
        { address: WALLET, lamports: "-505000", token: null },
        { address: USDC_MINT, lamports: "500000", token: null },
      ],
      computeUnits: 150,
      fee: 5000,
      slot: REAL_SUCCEEDED_TRANSFER.simulated.result.context.slot,
      logs: REAL_SUCCEEDED_TRANSFER.simulated.result.value.logs,
    });
    expect(sent.map((s) => s.method)).toEqual(["getMultipleAccounts", "simulateTransaction"]);
  });

  test("a token account's change is read from its data on both sides, down to the unit", async () => {
    const source = await tokenAccountOf(WALLET, USDC_MINT);
    const transaction = await signed(txOf(WALLET, [transferChecked(source, USDC_MINT, DEST, WALLET, 1_000_000n)]));
    const real = REAL_USDC_ACCOUNT.result.value;
    if (real === null) throw new Error("the funded account's USDC account should exist");
    const mint = REAL_SUCCEEDED_TRANSFER.pre.result.value[1];
    if (mint === null) throw new Error("the USDC mint should exist");
    const wallet = (lamports: number) => ({ data: ["", "base64"], executable: false, lamports, owner: SYSTEM_PROGRAM, rentEpoch: 18446744073709552000, space: 0 });
    const held = 351_548_385n;
    const moved = 1_000_000n;
    const pre = [wallet(Number(ONE_SOL)), real, mint, null, null];
    const post = [
      wallet(Number(ONE_SOL - 5_000n - TOKEN_ACCOUNT_RENT)),
      { ...real, data: [tokenData(USDC_MINT, WALLET, held - moved), "base64"] },
      mint,
      { data: [tokenData(USDC_MINT, WALLET, moved), "base64"], executable: false, lamports: Number(TOKEN_ACCOUNT_RENT), owner: TOKEN_PROGRAM, rentEpoch: 18446744073709552000, space: 165 },
      null,
    ];
    const { app } = solana({
      getMultipleAccounts: { jsonrpc: "2.0", result: { context: { slot: 1 }, value: pre }, id: 1 },
      simulateTransaction: { jsonrpc: "2.0", result: { context: { slot: 2 }, value: { err: null, logs: ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success"], unitsConsumed: 4672, fee: 5000, accounts: post } }, id: 1 },
    });
    const res = await app.request("/simulate", json({ transaction }));
    expect(await res.json()).toEqual({
      result: "would_succeed",
      changes: [
        // The wallet pays the fee and the rent of the account it receives into; its USDC account pays the transfer.
        { address: WALLET, lamports: String(-5_000n - TOKEN_ACCOUNT_RENT), token: null },
        { address: source, lamports: "0", token: { mint: USDC_MINT, units: `-${moved}` } },
        { address: DEST, lamports: String(TOKEN_ACCOUNT_RENT), token: { mint: USDC_MINT, units: String(moved) } },
      ],
      computeUnits: 4672,
      fee: 5000,
      slot: 2,
      logs: ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success"],
    });
  });

  /** A funded wallet's deposit that fails at its seventh instruction, the transfer, for lack of funds. */
  const refused = {
    jsonrpc: "2.0",
    result: {
      context: { slot: 3 },
      value: {
        err: { InstructionError: [6, { CustomError: 1 }] },
        logs: ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]", "Program failed to complete: custom program error: 0x1"],
        unitsConsumed: 8941,
        fee: 5186,
        accounts: null,
      },
    },
    id: 1,
  };

  test("a funded wallet with no USDC fails at the transfer, and the outcome says so", async () => {
    const { app } = solana({ getMultipleAccounts: { jsonrpc: "2.0", result: { context: { slot: 2 }, value: funded(ONE_SOL, 0n) }, id: 1 }, simulateTransaction: refused });
    const res = await app.request("/simulate", json({ transaction: REAL_FAILED_DEPOSIT.signedTransaction }));
    const outcome = SimulationOutcomeSchema.parse(await res.json());
    expect(outcome.result === "would_fail" ? outcome.explanation : "").toBe("The wallet holds 0 USDC, so the deposit would fail. The order needs 10 USDC.");
    expect(outcome.computeUnits).toBe(8941);
    expect(outcome.logs).toHaveLength(2);
  });

  test("a wallet that holds some USDC but not enough is told how much it holds", async () => {
    const { app } = solana({ getMultipleAccounts: { jsonrpc: "2.0", result: { context: { slot: 2 }, value: funded(ONE_SOL, 3_500_000n) }, id: 1 }, simulateTransaction: refused });
    const res = await app.request("/simulate", json({ transaction: REAL_FAILED_DEPOSIT.signedTransaction }));
    const outcome = SimulationOutcomeSchema.parse(await res.json());
    expect(outcome.result === "would_fail" ? outcome.explanation : "").toBe("The wallet holds 3.5 USDC, too little for the order's 10 USDC.");
  });

  test("an error this reader has no words for is quoted as Solana sent it, never passed off as a success", async () => {
    const unknown = { jsonrpc: "2.0", result: { context: { slot: 4 }, value: { err: "SomeNewError", logs: [], unitsConsumed: 0, accounts: null } }, id: 1 };
    const { app } = solana({ getMultipleAccounts: REAL_FAILED_DEPOSIT.pre, simulateTransaction: unknown });
    const res = await app.request("/simulate", json({ transaction: REAL_FAILED_DEPOSIT.signedTransaction }));
    const outcome = SimulationOutcomeSchema.parse(await res.json());
    expect(outcome).toMatchObject({ result: "would_fail", error: "SomeNewError", explanation: 'Solana would refuse this transaction: "SomeNewError".' });
  });

  test("a body that is not a transaction is refused before Solana is asked", async () => {
    const { app, sent } = solana({});
    for (const body of [{}, { transaction: "not base64!" }, { transaction: base64Of(txOf(WALLET, [solTransfer(WALLET, USDC_MINT, 1n)])).slice(0, 40) }]) {
      const res = await app.request("/simulate", json(body));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("invalid_request");
    }
    expect(sent).toHaveLength(0);
  });

  test("a success that says nothing about the accounts is an upstream failure, not an empty success", async () => {
    const silent = { ...REAL_SUCCEEDED_TRANSFER.simulated, result: { ...REAL_SUCCEEDED_TRANSFER.simulated.result, value: { ...REAL_SUCCEEDED_TRANSFER.simulated.result.value, accounts: null } } };
    const transaction = await signed(txOf(WALLET, [solTransfer(WALLET, USDC_MINT, 500_000n)]));
    const { app } = solana({ getMultipleAccounts: REAL_SUCCEEDED_TRANSFER.pre, simulateTransaction: silent });
    const res = await app.request("/simulate", json({ transaction }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "upstream", message: "Solana simulated the deposit but did not say what it would change." });
  });
});

describe("balances", () => {
  test("a funded wallet's SOL and USDC come from its balance and its USDC accounts", async () => {
    const { app, sent } = solana({ getBalance: REAL_BALANCES.balance, getTokenAccountsByOwner: REAL_BALANCES.usdcAccounts });
    const res = await app.request(`/balances?address=${FUNDED_ACCOUNT}`);
    expect(res.status).toBe(200);
    expect(BalancesSchema.parse(await res.json())).toEqual({ lamports: "545041163026", usdc: "351548385" });
    expect(sent.map((s) => s.method)).toEqual(["getBalance", "getTokenAccountsByOwner"]);
    expect(sent[1]?.params).toEqual([FUNDED_ACCOUNT, { mint: USDC_MINT }, { commitment: "confirmed", encoding: "jsonParsed" }]);
  });

  test("the test wallet holds no SOL and no USDC", async () => {
    const { app } = solana({ getBalance: REAL_EMPTY_BALANCES.balance, getTokenAccountsByOwner: REAL_EMPTY_BALANCES.usdcAccounts });
    expect(await (await app.request("/balances?address=GeB73Lo552rhaTXRhVde4ENHhcxpsQKx3qDcxQH8PwAa")).json()).toEqual({ lamports: "0", usdc: "0" });
  });

  test("an address that is not one is refused before Solana is asked", async () => {
    const { app, sent } = solana({});
    const res = await app.request("/balances?address=not-an-address");
    expect(res.status).toBe(400);
    expect(sent).toHaveLength(0);
  });
});

describe("when Solana cannot answer", () => {
  const throwing: typeof fetch = Object.assign(
    async () => {
      throw new Error("socket closed");
    },
    { preconnect: () => {} },
  );

  test("an unreachable RPC is a 502 the browser can show, for both routes", async () => {
    const app = solanaRoutes({ rpcUrl: "https://rpc.test", fetch: throwing });
    const balances = await app.request(`/balances?address=${WALLET}`);
    expect(balances.status).toBe(502);
    expect((await balances.json()).message).toBe("Solana could not be reached: socket closed");
    const transaction = await signed(txOf(WALLET, [solTransfer(WALLET, USDC_MINT, 1n)]));
    expect((await app.request("/simulate", json({ transaction }))).status).toBe(502);
  });

  test("a rate-limited RPC is a 429, and any other JSON-RPC error a 502 with Solana's message", async () => {
    const limited = solana({
      getBalance: { jsonrpc: "2.0", error: { code: -32_902, message: "Too many requests for a specific RPC call" }, id: 1 },
      getTokenAccountsByOwner: REAL_EMPTY_BALANCES.usdcAccounts,
    });
    const res = await limited.app.request(`/balances?address=${WALLET}`);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ code: "upstream", message: "Solana: Too many requests for a specific RPC call" });

    const broken = solana({
      getBalance: { jsonrpc: "2.0", error: { code: -32_602, message: "Node is unhealthy" }, id: 1 },
      getTokenAccountsByOwner: REAL_EMPTY_BALANCES.usdcAccounts,
    });
    expect((await broken.app.request(`/balances?address=${WALLET}`)).status).toBe(502);
  });

  test("an answer in a shape this reader does not know is a 502 naming the field", async () => {
    const { app } = solana({ getBalance: { jsonrpc: "2.0", result: { context: { slot: 1 }, value: "many" }, id: 1 }, getTokenAccountsByOwner: REAL_EMPTY_BALANCES.usdcAccounts });
    const res = await app.request(`/balances?address=${WALLET}`);
    expect(res.status).toBe(502);
    expect((await res.json()).message).toContain("(value)");
  });
});

test("past its minute's pace of wallet checks an address is answered 429, and the pace returns next minute", async () => {
  const now = Date.parse("2026-12-03T00:00:00Z");
  let clock = now;
  const rpc = solana({ getBalance: REAL_BALANCES.balance, getTokenAccountsByOwner: REAL_BALANCES.usdcAccounts });
  const app = createApp({ ...fixtureDeps(() => null, now), now: () => clock }, {
    trustFlyClientIp: false,
    jupiter: new Hono(),
    publicOrigin: null,
    limits: { ...DEFAULT_LIMITS, solanaPerMinute: 2 },
    solana: solanaRoutes({ rpcUrl: "https://rpc.test", fetch: rpc.fetch }),
  });
  const balances = (ip: string) => app.request(`/api/solana/balances?address=${FUNDED_ACCOUNT}`, {}, { ip });
  for (let i = 0; i < 2; i++) expect((await balances("10.0.0.1")).status).toBe(200);
  const third = await balances("10.0.0.1");
  expect(third.status).toBe(429);
  expect(await third.json()).toEqual({ code: "invalid_request", message: "Too many wallet checks. Try again in a minute." });
  // Another address has its own pace, and this one gets its back next minute.
  expect((await balances("10.0.0.2")).status).toBe(200);
  clock += 60_000;
  expect((await balances("10.0.0.1")).status).toBe(200);
  expect(rpc.sent.filter((s) => s.method === "getBalance")).toHaveLength(4);
});
