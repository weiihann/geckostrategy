/**
 * Usage: bun --env-file=.env scripts/jupiter-live.ts [--send | --simulate]
 *
 * Walks the drawer's flow against the real Jupiter API, through the server's own routes (created in this process,
 * keyless), with the keypair from SOLANA_PAYER_SECRET_KEY in place of the wallet. The client code is the browser's:
 * the same plan, ticket, inspect, place, cancel and rehearse from web/src/jupiter.
 *
 * Without a flag nothing is signed or sent. The run reads the wallet's balances on mainnet, prices WIF, signs in,
 * plans a $10 USDC limit buy at half the price, crafts its deposit and runs the drawer's check on that deposit.
 *
 * With --simulate the server runs in rehearsal mode instead: the keypair signs the checked deposit, the server's
 * /api/solana/simulate has Solana simulate it on mainnet, and the outcome is printed. Nothing is sent, placed or kept.
 *
 * With --send the server runs live. The run signs and places the order, lists it, cancels it and withdraws, printing
 * each signature as a Solscan link and the balances before and after.
 *
 * Each step logs one line, and any failure stops the run naming its step.
 */
import { Keypair } from "@solana/web3.js";
import { z } from "zod";
import { SOL_MINT, USDC_MINT } from "../src/core/jupiter";
import { shortId } from "../src/core/format";
import type { SimulationOutcome } from "../src/core/solana";
import { createApp } from "../src/server/app";
import { jupiterRoutes } from "../src/server/jupiter";
import { feeReader } from "../src/server/fees";
import { solanaRpc, solanaRoutes } from "../src/server/solana";
import { openSavedStore } from "../src/server/store";
import { cancel, jupiterApi, prepare, refusalOf, signIn, signAndPlace, ticketFor, type Signer, type Ticket } from "../web/src/jupiter/live";
import { rehearse, simulateVia } from "../web/src/jupiter/rehearsal";

const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
/** Mainnet, whatever SOLANA_RPC_URL in .env says: the orders and the balances in this report are mainnet's. */
const RPC = "https://api.mainnet-beta.solana.com";
const BUY_USD = 10;
const UNDER_PRICE = 0.5;
const send = process.argv.includes("--send");
const simulate = process.argv.includes("--simulate");
if (send && simulate) throw new Error("--send places a real order and --simulate never does: choose one.");

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Decodes base58 with bigint arithmetic, the inverse of live.ts's base58, so no decoding library joins the scripts. */
function fromBase58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) {
    const digit = BASE58.indexOf(c);
    if (digit < 0) throw new Error("it holds a character that is not base58");
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  const ones = text.length - text.replace(/^1+/, "").length;
  return Uint8Array.from([...new Array<number>(ones).fill(0), ...bytes]);
}

/** A Solana JSON-RPC answer. The result is parsed by each call's own schema. */
const RpcAnswer = z.object({ result: z.unknown(), error: z.object({ message: z.string() }).optional() });

async function rpc<T>(method: string, params: unknown[], result: z.ZodType<T>): Promise<T> {
  const res = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const answer = RpcAnswer.parse(await res.json());
  if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
  return result.parse(answer.result);
}

const Lamports = z.object({ value: z.number().int().nonnegative() });
const TokenAccounts = z.object({
  value: z.array(z.object({ account: z.object({ data: z.object({ parsed: z.object({ info: z.object({ tokenAmount: z.object({ amount: z.string() }) }) }) }) }) })),
});

interface Balances {
  readonly sol: number;
  readonly usdc: number;
  /** False when the wallet has no USDC token account, so the deposit would have to create one. */
  readonly usdcAccount: boolean;
}

async function balances(wallet: string): Promise<Balances> {
  const lamports = await rpc("getBalance", [wallet], Lamports);
  const accounts = await rpc("getTokenAccountsByOwner", [wallet, { mint: USDC_MINT }, { encoding: "jsonParsed" }], TokenAccounts);
  const units = accounts.value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
  return { sol: lamports.value / 1_000_000_000, usdc: Number(units) / 1_000_000, usdcAccount: accounts.value.length > 0 };
}

const balanceText = (b: Balances): string => `SOL ${b.sol.toFixed(9)}, USDC ${b.usdc.toFixed(6)}${b.usdcAccount ? "" : " (no USDC token account yet)"}`;
const solscan = (signature: string): string => `https://solscan.io/tx/${signature}`;

/** Runs one step and logs one line for it. A failure logs the step's name and stops the run. */
async function step<T>(name: string, detail: (out: T) => string, run: () => Promise<T>): Promise<T> {
  try {
    const out = await run();
    console.log(`${name}: ${detail(out)}`);
    return out;
  } catch (e) {
    console.log(`FAILED at ${name}: ${e instanceof Error ? e.message : String(e)}`);
    if (send && placed !== null) {
      console.log(`Order ${placed.id} may still be open on Jupiter with the deposit in its vault. Cancel it at https://jup.ag/limit, or rerun with --send after fixing the failure.`);
    }
    process.exit(1);
  }
}

// The order once it is placed, so a failure after that says where the money is.
let placed: { readonly id: string } | null = null;

const SecretKey = z.string().min(1).transform(fromBase58).refine((bytes) => bytes.length === 64, "a Solana keypair is 64 bytes");
const keypair = await Keypair.fromSecretKey(SecretKey.parse(process.env.SOLANA_PAYER_SECRET_KEY));
const wallet = keypair.publicKey.toBase58();
/** The wallet's stand-in: the keypair signs Jupiter's challenge message and its transactions. */
const signer: Signer = {
  signMessage: (message) => keypair.signBytes(message).then((signature) => ({ signature })),
  signTransaction: (tx) => tx.sign([keypair]).then(() => tx),
};

// The server as main.ts builds it, but keyless, so JUPITER_API_KEY in .env cannot change the run: live for --send, rehearsal for --simulate.
const app = createApp(
  { api: { get: () => Promise.reject(new Error("The Jupiter harness never calls CoinGecko.")), credits: 0 }, store: openSavedStore(":memory:"), fees: feeReader({ rpc: solanaRpc(RPC), store: openSavedStore(":memory:") }), now: Date.now, publicUrl: "http://localhost" },
  {
    trustFlyClientIp: false,
    publicOrigin: null,
    jupiter: jupiterRoutes({ mode: simulate ? "rehearsal" : "live", apiKey: null }),
    solana: solanaRoutes({ rpcUrl: RPC }),
  },
);
console.log(`${send ? "SEND" : simulate ? "SIMULATE" : "Dry run"}: wallet ${wallet}, mainnet, Jupiter ${simulate ? "in rehearsal" : "live"} and keyless.`);
const api = jupiterApi((url, init) => Promise.resolve(app.request(`http://localhost${url}`, init)));

/** What a send needs beyond the order's USDC: the network fee, and the rent of the token accounts Jupiter has the wallet create. */
const NEEDED_SOL = 0.01;
const before = await step("1. Balances", (b) => balanceText(b), async () => {
  const b = await balances(wallet);
  // Jupiter's deposit spends from the wallet's own USDC token account and creates none, so the USDC must have arrived first.
  if (send && (!b.usdcAccount || b.usdc < BUY_USD || b.sol < NEEDED_SOL)) throw new Error(`--send needs ${BUY_USD} USDC in the wallet, sent to it first so it has a USDC token account, and ${NEEDED_SOL} SOL for fees. It holds ${balanceText(b)}.`);
  return b;
});
const prices = await step("2. Price", (p) => `WIF $${p[WIF]?.usdPrice}, SOL $${p[SOL_MINT]?.usdPrice}`, () => api.prices([WIF, SOL_MINT]));
const market = { mint: WIF, tokenUsd: prices[WIF]?.usdPrice ?? 0, solUsd: prices[SOL_MINT]?.usdPrice ?? 0 };
const session = await step("3. Sign-in", (s) => `challenge signed and accepted, session lasts until ${s.expiresAt}`, () => signIn(api, signer, wallet));
const steps = { api, signer, address: wallet, token: session.accessToken, onStep: () => {} };

/** A limit buy well under the market, so Jupiter would not fill it while the run cancels it. */
const ticket: Ticket = ticketFor({ kind: "limit_buy", entry: { usd: market.tokenUsd * UNDER_PRICE, op: "touch" } }, { amount: BUY_USD, currency: "USD" }, market, Date.now());
if (ticket.family !== "price" || ticket.order.orderType === "otoco") throw new Error("the plan should be a single price order");
console.log(`4. Plan: buy WIF with ${BUY_USD} USDC when WIF drops to $${ticket.order.triggerPriceUsd} (${UNDER_PRICE * 100}% under $${market.tokenUsd}), order ${ticket.order.inputAmount} units of USDC, expires ${new Date(ticket.order.expiresAt).toISOString()}.`);

const { crafted, expectation } = await step("5. Craft", (c) => `${c.crafted.requestId}, ${ticket.order.inputAmount} units of USDC for vault ${c.crafted.receiverAddress}`, () => prepare(steps, ticket));
const verdict = await step("5. Inspect", (v) => (v === null ? "the drawer would sign this deposit: it moves the order's USDC into Jupiter's order account, and besides that only pays to create the order's token accounts" : `the drawer would REFUSE to sign it: ${v}`), () =>
  refusalOf(crafted.transaction, expectation),
);
if (verdict !== null) process.exit(1);

/** The outcome on one line: what Solana said, in its words and the server's. */
function outcomeText(o: SimulationOutcome): string {
  if (o.result === "would_fail") return `would fail. ${o.explanation} Solana's own error is ${JSON.stringify(o.error)}.`;
  const changes = o.changes.map((c) => `${c.address === wallet ? "the wallet" : shortId(c.address)} ${c.lamports} lamports${c.token ? ` and ${c.token.units} units of ${shortId(c.token.mint)}` : ""}`);
  return `would succeed, changing ${changes.join("; ")}.`;
}

if (simulate) {
  // The browser's rehearsal, word for word: the keypair signs the checked deposit, and the server has Solana simulate it.
  const { checked, outcome } = await step("6. Simulate", (r) => outcomeText(r.outcome), () => rehearse(steps, ticket, simulateVia((url, init) => Promise.resolve(app.request(`http://localhost${url}`, init)))));
  console.log(`   ${outcome.computeUnits} compute units, fee ${outcome.fee ?? "not reported"} lamports, slot ${outcome.slot}.`);
  console.log("Rehearsal stops here. The signed deposit was simulated and dropped. Nothing was sent or placed.");
  process.exit(0);
}

if (!send) {
  console.log("Dry run stops here. Nothing was signed or sent. With --send the run would next:");
  console.log(`  1. sign the deposit above, ${BUY_USD} USDC from ${wallet}, and post it with the order to Jupiter, which lands it on chain.`);
  console.log("  2. list the wallet's price orders until the new one is open.");
  console.log(`  3. cancel it: sign the withdrawal that returns the ${BUY_USD} USDC to ${wallet}, and confirm the cancellation.`);
  console.log("  4. print the deposit and withdrawal signatures as Solscan links, and the balances before and after.");
  console.log(`It needs ${BUY_USD} USDC in ${wallet}, sent to it first so it has a USDC token account, and about ${NEEDED_SOL} SOL for the network fee and the token accounts Jupiter has the wallet create. Now it holds ${balanceText(before)}.`);
  process.exit(0);
}

const order = await step("6. Place", (p) => `order ${p.id}, deposit ${solscan(p.txSignature)}${p.depositConfirmed === false ? " (still confirming)" : ""}`, () => signAndPlace(steps, ticket, { crafted, expectation }));
placed = order;

/** A fresh order can take a moment to open; Jupiter refuses to cancel one that has not. */
async function untilOpen(): Promise<string> {
  for (let tries = 1; ; tries++) {
    const listing = await api.orders(session.accessToken, "price");
    const mine = listing.orders.find((o) => o.id === order.id);
    if (mine?.state === "open") return `state ${mine.state}, ${mine.inputAmount} in, ${mine.remainingInputAmount ?? mine.inputAmount} left, trigger $${mine.triggerPriceUsd}`;
    if (mine !== undefined && mine.state !== "pending") return `state ${mine.state}, ${mine.inputAmount} in, trigger $${mine.triggerPriceUsd}`;
    if (tries === 6) throw new Error(`order ${order.id} is still ${mine === undefined ? "not listed" : mine.state} after ${tries} reads of ${listing.pagination.total} orders`);
    await new Promise((r) => setTimeout(r, 3_000));
  }
}
await step("7. List", (s) => `order ${order.id} is listed: ${s}`, untilOpen);
const withdrawn = await step("8. Cancel and withdraw", (w) => `order ${w.id} cancelled, withdrawal ${solscan(w.txSignature)}`, () => cancel(steps, "price", order.id, ticket.order.inputMint));
placed = null;
await step("9. Balances after", (b) => `${balanceText(b)}, before ${balanceText(before)}`, () => balances(wallet));
console.log(`Done. Deposit ${solscan(order.txSignature)} and withdrawal ${solscan(withdrawn.txSignature)}.`);
