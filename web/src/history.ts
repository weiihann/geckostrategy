import { z } from "zod";
import type { RunResult } from "../../src/core/result";
import type { DataSource } from "./data/source";
import type { PinnedBaseline } from "./useLab";

export const MAX_HISTORY = 50;

export const HistoryEntrySchema = z.object({
  runId: z.string().min(1),
  say: z.string().min(1),
  symbol: z.string().min(1),
  pnlPct: z.number().finite(),
  holdPct: z.number().finite(),
  at: z.number().finite(),
});

export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

/** Minimal storage surface so tests run in memory without touching globals. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function historyKey(kind: DataSource["kind"]): string {
  return `gs.history.v1.${kind}`;
}

export function defaultStorage(): StorageLike | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

/** Newest first, deduped by runId (keeping the newest occurrence), capped at MAX_HISTORY. */
function normalize(entries: readonly HistoryEntry[]): HistoryEntry[] {
  const sorted = [...entries].sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  const out: HistoryEntry[] = [];
  for (const entry of sorted) {
    if (seen.has(entry.runId)) continue;
    seen.add(entry.runId);
    out.push(entry);
    if (out.length >= MAX_HISTORY) break;
  }
  return out;
}

/** Parses raw JSON from storage at the boundary, dropping malformed entries. */
export function parseHistory(raw: string | null): HistoryEntry[] {
  if (raw === null) return [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(decoded)) return [];
  const valid: HistoryEntry[] = [];
  for (const item of decoded) {
    const parsed = HistoryEntrySchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return normalize(valid);
}

export function entryFromResult(say: string, result: RunResult, at = Date.now()): HistoryEntry {
  return {
    runId: result.id,
    say,
    symbol: result.token.symbol,
    pnlPct: result.metrics.pnlPct,
    holdPct: result.metrics.holdPct,
    at,
  };
}

export function recordHistory(entries: readonly HistoryEntry[], next: HistoryEntry): HistoryEntry[] {
  return normalize([next, ...entries.filter((e) => e.runId !== next.runId)]);
}

export function removeHistory(entries: readonly HistoryEntry[], runId: string): HistoryEntry[] {
  return entries.filter((e) => e.runId !== runId);
}

export function readHistory(kind: DataSource["kind"], storage: StorageLike | null = defaultStorage()): HistoryEntry[] {
  if (storage === null) return [];
  try {
    return parseHistory(storage.getItem(historyKey(kind)));
  } catch {
    return [];
  }
}

export function writeHistory(kind: DataSource["kind"], entries: readonly HistoryEntry[], storage: StorageLike | null = defaultStorage()): void {
  if (storage === null) return;
  try {
    storage.setItem(historyKey(kind), JSON.stringify(entries));
  } catch {
    // Private browsing or quota failures keep the in-memory list working for this session.
  }
}

export function addHistoryEntry(kind: DataSource["kind"], next: HistoryEntry, storage: StorageLike | null = defaultStorage()): HistoryEntry[] {
  const updated = recordHistory(readHistory(kind, storage), next);
  writeHistory(kind, updated, storage);
  return updated;
}

export function deleteHistoryEntry(kind: DataSource["kind"], runId: string, storage: StorageLike | null = defaultStorage()): HistoryEntry[] {
  const updated = removeHistory(readHistory(kind, storage), runId);
  writeHistory(kind, updated, storage);
  return updated;
}

const EquityPointSchema = z.tuple([z.number().finite(), z.number().finite()]);

export const PinnedBaselineSchema: z.ZodType<PinnedBaseline> = z.object({
  runId: z.string().min(1),
  sentence: z.string().min(1),
  symbol: z.string().min(1),
  tokenAddress: z.string().min(1),
  poolAddress: z.string().min(1),
  poolName: z.string().min(1),
  period: z.object({
    from: z.number().finite(),
    to: z.number().finite(),
  }),
  pnlPct: z.number().finite(),
  maxDrawdownPct: z.number().finite(),
  trades: z.number().int().nonnegative(),
  costsUsd: z.number().finite().nonnegative(),
  beatPct: z.number().finite().nullable(),
  equity: z.array(EquityPointSchema),
});

export function baselineKey(kind: DataSource["kind"]): string {
  return `gs.baseline.v1.${kind}`;
}

/** Parses a stored pinned baseline at the storage boundary, returning null when absent or malformed. */
export function parseBaseline(raw: string | null): PinnedBaseline | null {
  if (raw === null || raw === "") return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = PinnedBaselineSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

export function readBaseline(kind: DataSource["kind"], storage: StorageLike | null = defaultStorage()): PinnedBaseline | null {
  if (storage === null) return null;
  try {
    return parseBaseline(storage.getItem(baselineKey(kind)));
  } catch {
    return null;
  }
}

export function writeBaseline(kind: DataSource["kind"], baseline: PinnedBaseline | null, storage: StorageLike | null = defaultStorage()): void {
  if (storage === null) return;
  try {
    storage.setItem(baselineKey(kind), baseline === null ? "" : JSON.stringify(baseline));
  } catch {
    // Private browsing or quota failures keep the in-memory pin working for this session.
  }
}
