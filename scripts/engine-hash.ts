import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The code that makes a run's fills: the engine, and the script runtime that feeds it a script's orders. */
const DIRS = ["engine", "script"];

/**
 * The tag every result carries to name the code that made it. The web build and the server both call this, so a run
 * made in the browser and a run made on the server by the same code share a tag.
 */
export function engineHash(): string {
  const sources = DIRS.flatMap((name) => {
    const dir = join(import.meta.dirname, "..", "src", name);
    return readdirSync(dir)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .sort()
      .map((file) => readFileSync(join(dir, file), "utf8"));
  });
  return createHash("sha256").update(sources.join("")).digest("hex").slice(0, 16);
}
