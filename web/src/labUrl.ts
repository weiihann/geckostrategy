import type { RunResult } from "../../src/core/result";
import { compactUsd, priceText, shortId } from "../../src/core/format";
import type { Entry, Exit, Strategy } from "../../src/core/strategy";
import type { DataSource } from "./data/source";

/**
 * The lab's own address, `/?run=<id>&say=<sentence>`, so a reload reopens the lab on that run. The run carries no
 * sentence, so the sentence rides in the URL, and bare `/?run=<id>` links fall back to a plain sentence from the plan.
 */
export function labUrl(runId: string, sentence: string): string {
  return `/?${new URLSearchParams({ run: runId, say: sentence }).toString()}`;
}

export function shareUrlOf(runId: string, sentence: string): string {
  const path = labUrl(runId, sentence);
  return typeof location === "undefined" ? path : `${location.origin}${path}`;
}

export function readLabUrl(search: string): { readonly runId: string; readonly sentence: string } | null {
  const params = new URLSearchParams(search);
  const runId = params.get("run");
  if (!runId) return null;
  return { runId, sentence: params.get("say") ?? "" };
}

function entrySentence(token: string, entry: Entry): string {
  switch (entry.type) {
    case "at_start":
      return `Buy ${token} now`;
    case "price":
      return `Buy ${token} when it hits $${priceText(entry.usd)}`;
    case "market_cap":
      return `Buy ${token} at ${compactUsd(entry.usd)} market cap`;
    case "drop_from_high":
      return `Buy ${token} when it drops ${entry.pct}%`;
    case "rise_within":
      return `Buy ${token} when it rises ${entry.pct}% in ${entry.within_hours}h`;
    case "schedule":
      return `Buy ${token} every ${entry.every_hours}h`;
  }
}

function exitSentence(exit: Exit): string {
  switch (exit.type) {
    case "price":
      return exit.op === "<=" ? `stop at $${priceText(exit.usd)}` : `sell at $${priceText(exit.usd)}`;
    case "market_cap":
      return exit.op === "<=" ? `stop at ${compactUsd(exit.usd)} market cap` : `sell at ${compactUsd(exit.usd)} market cap`;
    case "gain_pct":
      return `sell at +${exit.pct}%`;
    case "loss_pct":
      return `stop at ${exit.pct}% loss`;
    case "trailing_pct":
      return `${exit.pct}% trailing stop`;
    case "after_hours":
      return `sell after ${exit.hours}h`;
  }
}

function strategySentence(s: Strategy): string {
  const parts = [entrySentence(s.token, s.entry), ...s.exits.map(exitSentence)];
  return parts.join(", ");
}

export function fallbackSentenceOf(result: RunResult): string {
  switch (result.plan.kind) {
    case "script": return result.plan.script.summary[0] ?? result.token.symbol;
    case "copy": return `Copy of ${shortId(result.plan.copy.wallet)}`;
    case "rule": return strategySentence(result.plan.strategy);
  }
}

export type RestoreOutcome =
  | { readonly kind: "empty" }
  | { readonly kind: "found"; readonly runId: string; readonly sentence: string; readonly result: RunResult }
  | { readonly kind: "missing"; readonly runId: string; readonly sentence: string };

/** Reopens a run from a lab URL query string without reloading the page. */
export async function restoreLabUrl(source: DataSource, search: string): Promise<RestoreOutcome> {
  const link = readLabUrl(search);
  if (!link) return { kind: "empty" };
  const result = await source.getRun(link.runId).catch(() => null);
  if (result) {
    // A copy has no sentence, so the composer stays empty under it.
    const sentence = result.plan.kind === "copy" ? "" : link.sentence.trim() !== "" ? link.sentence : fallbackSentenceOf(result);
    return { kind: "found", runId: link.runId, sentence, result };
  }
  return { kind: "missing", runId: link.runId, sentence: link.sentence };
}
