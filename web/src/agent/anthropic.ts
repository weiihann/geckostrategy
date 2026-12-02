/**
 * A client for Anthropic's Messages API, called straight from the trader's browser with their own key. Every reply is
 * parsed here, so the rest of the app sees typed messages or one plain error sentence.
 */
import { z } from "zod";

export const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const API_VERSION = "2026-10-21";

/** `fetch`, as a seam, so tests answer without a network. */
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A content block as the API sent it. Assistant turns go back to the API unchanged, thinking signatures included,
 * so every field is kept.
 */
const ContentBlockSchema = z.looseObject({ type: z.string() });
export type ContentBlock = z.infer<typeof ContentBlockSchema>;

export const ToolUseSchema = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.unknown() });
export type ToolUse = z.infer<typeof ToolUseSchema>;

const MessageSchema = z.object({ content: z.array(ContentBlockSchema), stop_reason: z.string().nullable() });
export type Message = z.infer<typeof MessageSchema>;

const ErrorBodySchema = z.object({ error: z.object({ type: z.string(), message: z.string() }) });

export type UserBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_result"; readonly tool_use_id: string; readonly content: string; readonly is_error: boolean };

export type Turn =
  | { readonly role: "user"; readonly content: string | readonly UserBlock[] }
  | { readonly role: "assistant"; readonly content: readonly ContentBlock[] };

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly strict: boolean;
  readonly input_schema: Readonly<Record<string, unknown>>;
}

export interface MessagesRequest {
  readonly model: string;
  readonly max_tokens: number;
  /** One block, cached: the toolkit makes it long, and every write and fix sends it again. */
  readonly system: readonly { readonly type: "text"; readonly text: string; readonly cache_control: { readonly type: "ephemeral" } }[];
  readonly tools: readonly Tool[];
  readonly tool_choice: { readonly type: "auto" };
  readonly messages: readonly Turn[];
}

export type Reply = { readonly ok: true; readonly message: Message } | { readonly ok: false; readonly error: string };

function statusText(status: number, detail: string | null): string {
  if (status === 401) return "Anthropic rejected this key. Check it in the key settings.";
  if (status === 403) return "This key isn't allowed to use that model. Pick another model in the key settings.";
  if (status === 429) return "Anthropic is rate limiting this key. Try again in a minute.";
  if (status === 529) return "Anthropic is overloaded right now. Try again in a minute.";
  return detail ? `Anthropic answered ${status}. ${detail}` : `Anthropic answered ${status}.`;
}

export async function createMessage(fetcher: Fetcher, key: string, request: MessagesRequest, signal?: AbortSignal): Promise<Reply> {
  let response: Response;
  try {
    response = await fetcher(MESSAGES_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": API_VERSION,
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify(request),
      ...(signal ? { signal } : {}),
    });
  } catch {
    return { ok: false, error: "Couldn't reach api.anthropic.com. Check the connection and try again." };
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = ErrorBodySchema.safeParse(body);
    return { ok: false, error: statusText(response.status, parsed.success ? parsed.data.error.message : null) };
  }
  const parsed = MessageSchema.safeParse(body);
  return parsed.success ? { ok: true, message: parsed.data } : { ok: false, error: "Anthropic sent a reply this page couldn't read." };
}
