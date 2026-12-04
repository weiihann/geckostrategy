/**
 * The live DataSource: the server routes in src/core/api.ts. Every response is parsed against the contract at this
 * boundary, and a run streams its progress as server-sent events that end with the outcome.
 */
import { z } from "zod";
import type { Progress } from "../../../src/core/api";
import type { RunErrorCode, RunOutcome } from "../../../src/core/result";
import type { Cohort } from "../../../src/core/cohort";
import { encodeParam, type CopyAsk } from "../../../src/core/strategy";
import { EXAMPLES } from "../../../src/parse";
import type { DataSource } from "./source";
import { CohortResponseSchema, PreviewSchema, RunEventSchema, RunResultSchema, ScriptSavedSchema, TokensSchema, TopTradersSchema, WalletLookupSchema, WhatIfResponseSchema } from "./wire";

/** Opens an event stream and returns its close. A seam, so tests feed events without a server. */
export type OpenStream = (url: string, on: { readonly message: (data: string) => void; readonly error: () => void }) => () => void;

export const openEventSource: OpenStream = (url, on) => {
  const source = new EventSource(url);
  source.onmessage = (event: MessageEvent<unknown>) => on.message(typeof event.data === "string" ? event.data : "");
  source.onerror = () => on.error();
  return () => source.close();
};

export interface LiveSourceOptions {
  /** Pass `init` through: a script run posts the script before it streams. */
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly openStream: OpenStream;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The server explains a refusal, such as a 429 rate limit, as `{ "error": "<message>" }`. */
const RefusalSchema = z.object({ error: z.string().min(1) });

/** The server's own words for a failed request when it sent them, else the status. */
async function refusalText(response: Response, url: string): Promise<string> {
  const parsed = RefusalSchema.safeParse(await response.json().catch(() => undefined));
  return parsed.success ? parsed.data.error : `The server answered ${response.status} for ${url.split("?")[0]}.`;
}

type Outcome<O> = Progress | { readonly type: "outcome"; readonly outcome: O };

/**
 * Follows one stream to its outcome. An event that does not parse, or a connection that drops first, ends it with an
 * `upstream` failure, so the UI always gets an outcome and EventSource never retries a run behind its back.
 */
export function followStream<O>(
  open: OpenStream,
  url: string,
  events: z.ZodType<Outcome<O>>,
  onProgress: (progress: Progress) => void,
  failed: (message: string) => O,
  signal?: AbortSignal,
): Promise<O> {
  if (signal?.aborted) return Promise.resolve(failed("Run cancelled."));
  const { promise, resolve } = Promise.withResolvers<O>();
  let done = false;
  let close: (() => void) | null = null;
  const onAbort = () => finish(failed("Run cancelled."));
  const finish = (outcome: O) => {
    if (done) return;
    done = true;
    signal?.removeEventListener("abort", onAbort);
    close?.();
    resolve(outcome);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  close = open(url, {
    message: (data) => {
      if (done) return;
      const parsed = events.safeParse(parseJson(data));
      if (!parsed.success) return finish(failed("The server sent an update this page could not read."));
      if (parsed.data.type === "progress") onProgress(parsed.data);
      else finish(parsed.data.outcome);
    },
    error: () => finish(failed("The connection to the server dropped before the work finished. Try again.")),
  });
  if (done) close();
  return promise;
}

export function createLiveSource(options: LiveSourceOptions): DataSource {
  const getJson = async <T>(url: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> => {
    const response = await options.fetch(url, signal === undefined ? undefined : { signal });
    if (!response.ok) throw new Error(await refusalText(response, url));
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new Error("The server sent data this page could not read.");
    return parsed.data;
  };
  const query = (params: Record<string, string>) => new URLSearchParams(params).toString();
  const failed = (code: RunErrorCode, message: string): RunOutcome => ({ ok: false, error: { code, message } });
  const stream = (url: string, onProgress: (progress: Progress) => void, signal?: AbortSignal) =>
    followStream<RunOutcome>(options.openStream, url, RunEventSchema, onProgress, (message) => failed("upstream", message), signal);
  const copyUrl = (ask: CopyAsk, pool: string) => `/api/run?${query({ wallet: ask.wallet, from: ask.window.from, to: ask.window.to, token: ask.token, pool })}`;

  return {
    kind: "live",
    examples: EXAMPLES,
    async searchTokens(q) {
      return (await getJson(`/api/tokens?${query({ q })}`, TokensSchema)).candidates;
    },
    async preview(pool, period) {
      return (await getJson(`/api/preview?${query({ pool, period: encodeParam(period) })}`, PreviewSchema)).candles;
    },
    async run({ plan, defaulted, pool }, onProgress, signal) {
      const d = defaulted.join(",");
      if (plan.kind === "rule") return stream(`/api/run?${query({ s: encodeParam(plan.strategy), d, pool })}`, onProgress, signal);
      // A copy reads its wallet again on the server, which answers from its cache.
      if (plan.kind === "copy") return stream(copyUrl(plan.copy, pool), onProgress, signal);
      // The server runs a script it holds, so the script goes up first and the run names it by id.
      const posted = await options
        .fetch("/api/scripts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(plan.script),
          ...(signal ? { signal } : {}),
        })
        .catch(() => null);
      if (signal?.aborted) return failed("upstream", "Run cancelled.");
      if (posted === null) return failed("upstream", "The server could not be reached to save the script. Try again.");
      if (!posted.ok) {
        const code: RunErrorCode = posted.status === 429 ? "rate_limited" : posted.status === 400 || posted.status === 413 ? "invalid_strategy" : "upstream";
        return failed(code, await refusalText(posted, "/api/scripts"));
      }
      const saved = ScriptSavedSchema.safeParse(await posted.json().catch(() => undefined));
      if (!saved.success) return failed("upstream", "The server sent a script id this page could not read.");
      return stream(`/api/run?${query({ script: saved.data.id, d, pool })}`, onProgress, signal);
    },
    async lookupWallet(wallet, window, signal) {
      return getJson(`/api/wallet?${query({ address: wallet, from: window.from, to: window.to })}`, WalletLookupSchema, signal);
    },
    async topTraders(token, signal) {
      return getJson(`/api/traders?${query({ token })}`, TopTradersSchema, signal);
    },
    copy(ask, pool, onProgress, signal) {
      return stream(copyUrl(ask, pool), onProgress, signal);
    },
    async getRun(id) {
      const response = await options.fetch(`/api/runs/${encodeURIComponent(id)}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(await refusalText(response, "/api/runs"));
      const parsed = RunResultSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("The server sent a run this page could not read.");
      return parsed.data;
    },
    async whatIf(result, sentence, signal) {
      const url = `/api/whatif?${query({ run: result.id, say: sentence })}`;
      const response = await options.fetch(url, { signal });
      if (!response.ok) throw new Error(await refusalText(response, "/api/whatif"));
      const parsed = WhatIfResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("The server sent a grid this page could not read.");
      return parsed.data.grid;
    },

    async cohort(result, signal): Promise<Cohort | null> {
      const response = await options.fetch(`/api/cohort?${query({ run: result.id })}`, { signal });
      if (!response.ok) throw new Error(await refusalText(response, "/api/cohort"));
      const parsed = CohortResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("The server sent a cohort this page could not read.");
      return parsed.data.cohort;
    },
  };
}
