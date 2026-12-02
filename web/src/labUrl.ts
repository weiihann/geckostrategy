import type { RunResult } from "../../src/core/result";
import type { DataSource } from "./data/source";

/**
 * The lab's own address, `/?run=<id>&say=<sentence>`, so a reload reopens the lab on that run. The run carries no
 * sentence, so the sentence rides in the URL.
 */
export function labUrl(runId: string, sentence: string): string {
  return `/?${new URLSearchParams({ run: runId, say: sentence }).toString()}`;
}

export function readLabUrl(search: string): { readonly runId: string; readonly sentence: string } | null {
  const params = new URLSearchParams(search);
  const runId = params.get("run");
  const sentence = params.get("say");
  return runId && sentence ? { runId, sentence } : null;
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
  if (result) return { kind: "found", runId: link.runId, sentence: link.sentence, result };
  return { kind: "missing", runId: link.runId, sentence: link.sentence };
}
