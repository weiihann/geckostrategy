import { z } from "zod";
import type { Script } from "../core/strategy";
import { EXAMPLE_SCRIPTS } from "./examples";
import { SAGE_IDEAS } from "./sage";

/**
 * Who wrote a program. The trader's own says so, as does one the lab built from their sentence. Of the rest, the lab's
 * prepared programs are told apart by their source, and every other program came through the connector from an AI agent.
 */
export const AuthorSchema = z.enum(["trader", "claude", "sage", "example"]);
export type Author = z.infer<typeof AuthorSchema>;

export function authorOf(script: Script): Author {
  if (script.author !== undefined || script.template !== undefined) return "trader";
  if (SAGE_IDEAS.some((idea) => idea.script.source === script.source)) return "sage";
  if (EXAMPLE_SCRIPTS.some((example) => example.script.source === script.source)) return "example";
  return "claude";
}
