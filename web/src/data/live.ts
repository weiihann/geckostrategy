/**
 * The live DataSource: the server routes in src/core/api.ts. Every response is parsed against the contract at this
 * boundary, and runs and stress tests stream their progress as server-sent events that end with the outcome.
 */
import { z } from "zod";
import type { Progress } from "../../../src/core/api";
import type { RunOutcome, StressOutcome } from "../../../src/core/result";
import { encodeParam } from "../../../src/core/strategy";
import { EXAMPLES } from "../../../src/parse";
import type { DataSource } from "./source";
import { PreviewSchema, RunEventSchema, RunResultSchema, StressEventSchema, TokensSchema } from "./wire";

/** Opens an event stream and returns its close. A seam, so tests feed events without a server. */
export type OpenStream = (url: string, on: { readonly message: (data: string) => void; readonly error: () => void }) => () => void;

export const openEventSource: OpenStream = (url, on) => {
  const source = new EventSource(url);
  source.onmessage = (event: MessageEvent<unknown>) => on.message(typeof event.data === "string" ? event.data : "");
  source.onerror = () => on.error();
  return () => source.close();
};

export interface LiveSourceOptions {
  readonly fetch: (url: string) => Promise<Response>;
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
): Promise<O> {
  const { promise, resolve } = Promise.withResolvers<O>();
  let done = false;
  let close: (() => void) | null = null;
  const finish = (outcome: O) => {
    if (done) return;
    done = true;
    close?.();
    resolve(outcome);
  };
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
  const getJson = async <T>(url: string, schema: z.ZodType<T>): Promise<T> => {
    const response = await options.fetch(url);
    if (!response.ok) throw new Error(await refusalText(response, url));
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new Error("The server sent data this page could not read.");
    return parsed.data;
  };
  const query = (params: Record<string, string>) => new URLSearchParams(params).toString();

  return {
    kind: "live",
    examples: EXAMPLES,
    async searchTokens(q) {
      return (await getJson(`/api/tokens?${query({ q })}`, TokensSchema)).candidates;
    },
    async preview(pool, period) {
      return (await getJson(`/api/preview?${query({ pool, period: encodeParam(period) })}`, PreviewSchema)).candles;
    },
    run({ strategy, defaulted, pool }, onProgress) {
      const url = `/api/run?${query({ s: encodeParam(strategy), d: defaulted.join(","), pool })}`;
      return followStream<RunOutcome>(options.openStream, url, RunEventSchema, onProgress, (message) => ({ ok: false, error: { code: "upstream", message } }));
    },
    async getRun(id) {
      const response = await options.fetch(`/api/runs/${encodeURIComponent(id)}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(await refusalText(response, "/api/runs"));
      const parsed = RunResultSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("The server sent a run this page could not read.");
      return parsed.data;
    },
    stress({ runId, size }, onProgress) {
      const url = `/api/stress?${query({ run: runId, size: encodeParam(size) })}`;
      return followStream<StressOutcome>(options.openStream, url, StressEventSchema, onProgress, (message) => ({ ok: false, error: { code: "upstream", message } }));
    },
  };
}
