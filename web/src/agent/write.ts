/**
 * The write loop. Claude writes a script for the trader's sentence, the DataSource runs it, and a script that fails
 * goes back to Claude with the error, at most twice.
 */
import type { Progress } from "../../../src/core/api";
import type { RunOutcome } from "../../../src/core/result";
import { DEFAULT_PERIOD, DEFAULT_SIZE, MINUTE_MAX_DAYS, ScriptSchema } from "../../../src/core/strategy";
import type { Defaulted, Period, Script } from "../../../src/core/strategy";
import { z } from "zod";
import { createMessage, ToolUseSchema, type Fetcher, type ToolUse, type Turn, type UserBlock } from "./anthropic";
import type { AgentSettings } from "./key";
import { SUBMIT_TOOL, SubmitSchema, SYSTEM, TOOL_NAME } from "./prompt";

export const MAX_FIXES = 2;
const MAX_TOKENS = 16_000;

export type Written =
  /** The last run of the last script Claude wrote. Its outcome can still be a failure, such as a script_error after the last fix. */
  | { readonly kind: "ran"; readonly script: Script; readonly defaulted: readonly Defaulted[]; readonly outcome: RunOutcome }
  /** Claude says the data can't test the idea. Not an error: the trader asked for something the data lacks. */
  | { readonly kind: "cannot"; readonly text: string }
  /** The API failed, or Claude never submitted a script that parsed. */
  | { readonly kind: "failed"; readonly message: string };

export interface WriteRequest {
  readonly sentence: string;
  readonly settings: AgentSettings & { readonly key: string };
  readonly fetch: Fetcher;
  /** Runs a script through the DataSource as a `script` plan. */
  readonly run: (script: Script, defaulted: readonly Defaulted[]) => Promise<RunOutcome>;
  readonly onProgress: (progress: Progress) => void;
  readonly signal?: AbortSignal;
}

type Read =
  | { readonly kind: "script"; readonly script: Script; readonly defaulted: readonly Defaulted[] }
  | { readonly kind: "cannot"; readonly text: string }
  | { readonly kind: "invalid"; readonly error: string };

/** Turns the tool input into a Script, or names what is wrong with it in words Claude can act on. */
function read(input: unknown): Read {
  const submit = SubmitSchema.safeParse(input);
  if (!submit.success) return { kind: "invalid", error: z.prettifyError(submit.error) };
  const { token, source, summary, assumptions, size, period, timeframe, cannot } = submit.data;
  if (cannot !== undefined && cannot.trim() !== "") return { kind: "cannot", text: cannot.trim() };
  const fallback: Period = timeframe === "minute" ? { type: "last_days", days: MINUTE_MAX_DAYS } : DEFAULT_PERIOD;
  const script = ScriptSchema.safeParse({ token, source, summary, assumptions, size: size ?? DEFAULT_SIZE, period: period ?? fallback, ...(timeframe === undefined ? {} : { timeframe }) });
  if (!script.success) return { kind: "invalid", error: z.prettifyError(script.error) };
  const defaulted: Defaulted[] = [];
  if (size === undefined) defaulted.push("size");
  if (period === undefined) defaulted.push("period");
  return { kind: "script", script: script.data, defaulted };
}

function toolCall(content: readonly unknown[]): ToolUse | null {
  for (const block of content) {
    const call = ToolUseSchema.safeParse(block);
    if (call.success && call.data.name === TOOL_NAME) return call.data;
  }
  return null;
}

const failure = (call: ToolUse, text: string): UserBlock[] => [{ type: "tool_result", tool_use_id: call.id, content: text, is_error: true }];

export async function writeScript(req: WriteRequest): Promise<Written> {
  const messages: Turn[] = [{ role: "user", content: req.sentence }];
  for (let fix = 0; ; fix++) {
    req.onProgress(fix === 0 ? { type: "progress", step: "write", text: "Claude is writing the strategy" } : { type: "progress", step: "fix", text: `Claude is fixing the script, fix ${fix} of ${MAX_FIXES}` });
    const reply = await createMessage(
      req.fetch,
      req.settings.key,
      {
        model: req.settings.model,
        max_tokens: MAX_TOKENS,
        system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
        tools: [SUBMIT_TOOL],
        tool_choice: { type: "auto" },
        messages,
      },
      req.signal,
    );
    if (!reply.ok) return { kind: "failed", message: reply.error };
    messages.push({ role: "assistant", content: reply.message.content });
    const last = fix === MAX_FIXES;

    const call = toolCall(reply.message.content);
    if (call === null) {
      if (last) return { kind: "failed", message: "Claude answered without a script. Try rewording the idea." };
      messages.push({ role: "user", content: `Answer by calling ${TOOL_NAME}.` });
      continue;
    }
    const got = read(call.input);
    if (got.kind === "cannot") return got;
    if (got.kind === "invalid") {
      if (last) return { kind: "failed", message: "Claude's script didn't fit the format the engine needs. Try rewording the idea." };
      messages.push({ role: "user", content: failure(call, `The tool input is invalid.\n${got.error}`) });
      continue;
    }
    const outcome = await req.run(got.script, got.defaulted);
    if (outcome.ok || outcome.error.code !== "script_error" || last) return { kind: "ran", script: got.script, defaulted: got.defaulted, outcome };
    messages.push({ role: "user", content: failure(call, `The script failed when it ran.\n${outcome.error.message}`) });
  }
}
