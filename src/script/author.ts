import { z } from "zod";
import type { RunResult } from "../core/result";
import type { Script } from "../core/strategy";
import { EXAMPLE_SCRIPTS } from "./examples";
import { SAGE_IDEAS } from "./sage";

/**
 * Who a program is to the trader, as far as the lab can tell. The trader's own says so, as does one the lab built from
 * their sentence. Of the rest, the lab's prepared programs are known by their source, and a program is from the trader's
 * AI agent only when the run showing it says it arrived through the connector. Every other program is a custom one.
 */
export const AuthorSchema = z.enum(["trader", "agent", "custom", "sage", "example"]);
export type Author = z.infer<typeof AuthorSchema>;

/** `arrivedVia` is what the run showing `script` recorded about where it came from. Nothing recorded reads as a custom program. */
export function authorOf(script: Script, arrivedVia: RunResult["arrivedVia"]): Author {
  if (script.author !== undefined || script.template !== undefined) return "trader";
  if (SAGE_IDEAS.some((idea) => idea.script.source === script.source)) return "sage";
  if (EXAMPLE_SCRIPTS.some((example) => example.script.source === script.source)) return "example";
  return arrivedVia === "mcp" ? "agent" : "custom";
}
