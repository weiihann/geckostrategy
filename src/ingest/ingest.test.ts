// Runs the ingest CLI twice over the recorder's first hour against the real API and data/coingecko.sqlite.
// The first run may spend credits, up to 400. The second must insert nothing and spend nothing.
import { describe, expect, test } from "bun:test";
import { HOUR } from "./ingest";
import type { IngestReport } from "./ingest";
import { openStore } from "./store";

const DB_PATH = "data/coingecko.sqlite";

function runIngest(from: number, to: number): Promise<IngestReport> {
  const proc = Bun.spawn(["bun", "run", "src/ingest/cli.ts", "--from", new Date(from).toISOString(), "--to", new Date(to).toISOString(), "--max-credits", "400"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  return (async () => {
    const out = (await new Response(proc.stdout).text()).trim().split("\n").at(-1);
    const code = await proc.exited;
    if (code !== 0) throw new Error(`ingest exited with ${code}: ${(await new Response(proc.stderr).text()).slice(-2000)}`);
    return JSON.parse(out ?? "") as IngestReport;
  })();
}

describe("ingest CLI", () => {
  const probe = openStore(DB_PATH);
  const earliest = probe.earliestRecordedHour();
  probe.close();

  test(
    "the second run over the recorder's first hour inserts nothing and spends nothing",
    async () => {
      if (earliest === null) throw new Error("The recorder has not run yet, so there is no recorded hour to ingest");
      const first = await runIngest(earliest, earliest + HOUR);
      expect(first.source).toBe("recorded");
      expect(first.pools).toBeGreaterThan(0);
      const second = await runIngest(earliest, earliest + HOUR);
      expect(second).toMatchObject({ pools: first.pools, candles_inserted: 0, credits: 0, pools_failed: first.pools_failed });
      expect(first.credits).toBeLessThanOrEqual(400);
    },
    20 * 60_000,
  );
});
