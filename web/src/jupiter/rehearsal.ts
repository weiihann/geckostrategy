/**
 * Rehearsal: the live flow up to the wallet's signature, and no further. The wallet signs Jupiter's challenge and the
 * crafted deposit exactly as it would to place the order. Then the signed deposit goes to the server, which has Solana
 * simulate it without landing it, and it is dropped. Nothing here calls an order route, and a server in rehearsal mode
 * refuses one anyway.
 */
import type { Crafted } from "../../../src/core/jupiter";
import { SimulationOutcomeSchema, SimulateRequestSchema, type SimulationOutcome } from "../../../src/core/solana";
import { depositSummary } from "./summary";
import { JupiterFailure, answerOf, prepare, readingOf, walletSigns, type Send, type Steps, type Ticket } from "./live";

/** Has Solana run the signed deposit without landing it, and says what happened. */
export type Simulate = (signedTransaction: string) => Promise<SimulationOutcome>;

export interface Rehearsal {
  readonly crafted: Crafted;
  /** What the reader found the deposit does, since it passed: what moves, and what it may cost to set up. */
  readonly checked: string;
  readonly outcome: SimulationOutcome;
}

/** Signs in, crafts the deposit, has the wallet sign it once the reader passed it, and simulates it. No order is placed. */
export async function rehearse(steps: Steps, ticket: Ticket, simulate: Simulate): Promise<Rehearsal> {
  const { crafted, expectation } = await prepare(steps, ticket);
  steps.onStep("Checking the deposit");
  const reading = await readingOf(crafted.transaction, expectation);
  if (reading.refusal !== null) throw new JupiterFailure("unsafe", reading.refusal, null);
  steps.onStep("Approve the deposit");
  const signed = await walletSigns(steps.signer, crafted.transaction);
  steps.onStep("Simulating on Solana");
  return { crafted, checked: depositSummary(reading.spend, expectation), outcome: await simulate(signed) };
}

/** The server's /api/solana/simulate, where the signed deposit is simulated and then dropped. */
export function simulateVia(send: Send, base = "/api/solana"): Simulate {
  return async (signedTransaction) =>
    answerOf(
      await send(`${base}/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(SimulateRequestSchema.parse({ transaction: signedTransaction })),
      }),
      SimulationOutcomeSchema,
    );
}
