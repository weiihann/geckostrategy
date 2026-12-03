import { describe, expect, test } from "bun:test";
import { SOL_MINT, type JupiterMode } from "../../../src/core/jupiter";
import type { Size } from "../../../src/core/strategy";
import { jupiterRoutes } from "../../../src/server/jupiter";
import { cancel, JupiterFailure, jupiterApi, place, signIn, ticketFor, type JupiterApi, type Signer, type Steps } from "./live";
import { chooseFlow, MOCK_WALLET, mockJupiter, type JupiterFlow } from "./mock";
import type { JupiterOrder } from "./plan";

const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const LAST = 1.5;
const NOW = Date.parse("2026-12-02T00:00:00Z");
const usd: Size = { amount: 100, currency: "USD" };
const sol: Size = { amount: 1, currency: "SOL" };

describe("the mock flow, from sign-in to cancel", () => {
  const cases: readonly [string, JupiterOrder, Size][] = [
    ["a limit buy in dollars", { kind: "limit_buy", entry: { usd: 1.2, op: "touch" } }, usd],
    ["a limit buy in SOL", { kind: "limit_buy", entry: { usd: 1.2, op: "<=" } }, sol],
    ["a buy that arms a pair", { kind: "otoco", entry: { usd: 1.2, op: "touch" }, takeProfit: { kind: "above", pct: 100 }, stop: { kind: "below", pct: 20 } }, usd],
    ["a recurring buy", { kind: "dca", everyHours: 24, rounds: 4 }, usd],
  ];

  test.each(cases)("%s", async (_, order, size) => {
    const mock = mockJupiter({ mint: WIF, lastPrice: LAST });
    const signed: string[] = [];
    // The mock wallet, counted: each ask of it is a simulated signature.
    const signer: Signer = {
      signMessage: (m) => { signed.push(`message:${new TextDecoder().decode(m)}`); return mock.signer.signMessage(m); },
      signTransaction: (tx) => { signed.push("transaction"); return mock.signer.signTransaction(tx); },
    };
    const steps: string[] = [];
    const session = await signIn(mock.api, signer, mock.address);
    const s: Steps = { api: mock.api, signer, address: mock.address, token: session.accessToken, onStep: (t) => steps.push(t) };
    const prices = await mock.api.prices([WIF, SOL_MINT]);
    const ticket = ticketFor(order, size, { mint: WIF, tokenUsd: prices[WIF]?.usdPrice ?? 0, solUsd: prices[SOL_MINT]?.usdPrice ?? 0 }, NOW);

    // `place` runs the real inspect on the mock's deposit, so a deposit that failed the checks would throw here.
    const placed = await place(s, ticket);
    expect(mock.orders()).toEqual([{ id: placed.id, family: ticket.family, inputMint: ticket.order.inputMint, outputMint: ticket.order.outputMint, inputAmount: ticket.order.inputAmount }]);
    expect((await mock.api.orders("mock-token", ticket.family)).orders).toEqual([{ id: placed.id, state: "open", inputMint: ticket.order.inputMint, outputMint: ticket.order.outputMint, inputAmount: ticket.order.inputAmount }]);
    expect((await mock.api.orders("mock-token", ticket.family === "price" ? "dca" : "price")).orders).toEqual([]);
    expect(signed).toEqual([`message:Mock sign-in for ${MOCK_WALLET}. Nothing is sent to Jupiter.`, "transaction"]);
    expect(placed.txSignature).toMatch(/^mock-deposit-\d+$/);

    const withdrawn = await cancel(s, ticket.family, placed.id, ticket.order.inputMint);
    expect(withdrawn.id).toBe(placed.id);
    expect(mock.orders()).toEqual([]);
    expect((await mock.api.orders("mock-token", ticket.family)).orders).toEqual([]);
    expect(steps).toEqual([
      "Opening your Jupiter vault",
      "Preparing the deposit",
      "Approve the deposit",
      "Placing the order",
      "Stopping the order",
      "Approve the withdrawal",
      "Returning the funds to your wallet",
    ]);

    const again = await cancel(s, ticket.family, placed.id, ticket.order.inputMint).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(JupiterFailure);
  });

  test("the mock wallet is a fixed, clearly fake address, and prices come from the run's last price", async () => {
    const mock = mockJupiter({ mint: WIF, lastPrice: LAST });
    expect(mock.address.startsWith("MockWa11etNotReaL")).toBe(true);
    expect((await mock.api.prices([WIF, SOL_MINT]))[WIF]?.usdPrice).toBe(LAST);
  });
});

describe("chooseFlow", () => {
  /** An api that must never be asked for anything. */
  const refuse = () => Promise.reject(new Error("the server was called"));
  const untouched: JupiterApi = { mode: refuse, prices: refuse, challenge: refuse, verify: refuse, vault: refuse, craft: refuse, placePrice: refuse, placeDca: refuse, orders: refuse, cancel: refuse, confirmCancel: refuse };
  const jupiterWith = (replies: () => Response) =>
    Object.assign(async () => replies(), { preconnect: () => {} });
  /** The server's routes on a Jupiter that answers `reply`, in any mode and keyed or keyless. */
  const serverApi = (mode: JupiterMode, apiKey: string | null, reply: () => Response) => {
    const server = jupiterRoutes({ mode, apiKey, fetch: jupiterWith(reply) });
    return jupiterApi((url, init) => Promise.resolve(server.request(url, init)), "");
  };
  const priced = () => Response.json({ [WIF]: { usdPrice: 2, decimals: 6 }, [SOL_MINT]: { usdPrice: 150, decimals: 9 } });

  test("demo data plays on the mock without asking the server", async () => {
    const flow = await chooseFlow({ sourceKind: "demo", api: untouched, mint: WIF, lastPrice: LAST });
    expect(flow).toMatchObject({ kind: "mock", why: "demo", market: { tokenUsd: LAST } });
  });

  const cases: readonly [string, JupiterMode, string | null, () => Response, JupiterFlow["kind"], "server" | null][] = [
    ["a server in mock mode plays on the mock, key or no key, and never asks Jupiter", "mock", "k", () => { throw new Error("Jupiter was asked"); }, "mock", "server"],
    ["a rehearsal server without a key runs the rehearsal flow", "rehearsal", null, priced, "rehearsal", null],
    ["a rehearsal server with a key runs the rehearsal flow too", "rehearsal", "k", priced, "rehearsal", null],
    ["a live server without a key runs the real flow too", "live", null, priced, "live", null],
    ["a live server with a key runs the real flow, never the mock", "live", "k", priced, "live", null],
    ["a server whose Jupiter fails blocks rather than pretending", "live", "k", () => Response.json({ error: "down" }, { status: 500 }), "blocked", null],
    ["a server with a key and no price for the token blocks", "live", "k", () => Response.json({}), "blocked", null],
  ];
  test.each(cases)("%s", async (_, mode, apiKey, reply, kind, why) => {
    const flow = await chooseFlow({ sourceKind: "live", api: serverApi(mode, apiKey, reply), mint: WIF, lastPrice: LAST });
    expect(flow.kind).toBe(kind);
    expect(flow.kind === "mock" ? flow.why : null).toBe(why);
    if (flow.kind === "mock") expect(flow.market.tokenUsd).toBe(LAST);
    if (flow.kind === "live" || flow.kind === "rehearsal") expect(flow.market.tokenUsd).toBe(2);
  });

  test("a server that cannot be asked blocks, saying why", async () => {
    const flow = await chooseFlow({ sourceKind: "live", api: untouched, mint: WIF, lastPrice: LAST });
    expect(flow).toMatchObject({ kind: "blocked", message: "the server was called" });
  });
});
