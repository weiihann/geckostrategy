import { describe, expect, test } from "bun:test";
import type { Progress } from "../../../src/core/api";
import type { RunOutcome } from "../../../src/core/result";
import { ScriptSchema, type Defaulted, type Script } from "../../../src/core/strategy";
import { MESSAGES_URL, type Fetcher } from "./anthropic";
import { MAX_FIXES, writeScript, type WriteRequest } from "./write";

const KEY = "sk-ant-test-0123456789abcdef";

const SOURCE = "export default function onBar(t) {\n  if (t.position === null) t.buy({ tag: \"in\" });\n}";

function toolReply(input: Record<string, unknown>, id = "toolu_1") {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    stop_reason: "tool_use",
    content: [
      { type: "thinking", thinking: "", signature: "sig-abc" },
      { type: "tool_use", id, name: "submit_script", input },
    ],
  };
}

const script = (extra: Record<string, unknown> = {}) => ({ token: "WIF", source: SOURCE, summary: ["Buys at the first hour."], assumptions: [], ...extra });

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: { readonly messages: readonly { readonly role: string; readonly content: unknown }[] } & Record<string, unknown>;
}

/** Answers each request with the next reply and records what the page sent. */
function fakeFetch(replies: readonly unknown[]): { fetch: Fetcher; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: Fetcher = async (url, init) => {
    sent.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

const scriptError = (message: string): RunOutcome => ({ ok: false, error: { code: "script_error", message } });
const noData: RunOutcome = { ok: false, error: { code: "no_data", message: "No candles in that period." } };

function request(fetch: Fetcher, outcomes: readonly RunOutcome[]) {
  const runs: { script: Script; defaulted: readonly Defaulted[] }[] = [];
  const progress: Progress[] = [];
  const req: WriteRequest = {
    sentence: "Buy WIF when the 20 hour average crosses the 50 hour average",
    settings: { key: KEY, model: "claude-sonnet-5-5" },
    fetch,
    run: async (s, defaulted) => {
      runs.push({ script: s, defaulted });
      return outcomes[Math.min(runs.length - 1, outcomes.length - 1)]!;
    },
    onProgress: (p) => progress.push(p),
  };
  return { req, runs, progress };
}

describe("writeScript", () => {
  test("parses the submit_script input into a script and runs it, defaulting what the trader didn't say", async () => {
    const { fetch, sent } = fakeFetch([toolReply(script({ size: { amount: 2, currency: "SOL" } }))]);
    const { req, runs, progress } = request(fetch, [noData]);
    const written = await writeScript(req);

    expect(runs).toHaveLength(1);
    expect(ScriptSchema.parse(runs[0]!.script)).toEqual({
      token: "WIF", source: SOURCE, summary: ["Buys at the first hour."], assumptions: [],
      size: { amount: 2, currency: "SOL" }, period: { type: "last_days", days: 90 },
    });
    expect(runs[0]!.defaulted).toEqual(["period"]);
    expect(written).toEqual({ kind: "ran", script: runs[0]!.script, defaulted: ["period"], outcome: noData });
    expect(progress.map((p) => p.step)).toEqual(["write"]);
    expect(sent[0]!.headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(sent[0]!.headers.get("anthropic-version")).toBeString();
    expect(sent[0]!.body.messages).toEqual([{ role: "user", content: req.sentence }]);
  });

  test("a minute timeframe reaches the script, and with no period the run covers the last 14 days", async () => {
    const { fetch } = fakeFetch([toolReply(script({ timeframe: "minute" }))]);
    const { req, runs } = request(fetch, [noData]);
    await writeScript(req);

    expect(runs[0]!.script.timeframe).toBe("minute");
    expect(runs[0]!.script.period).toEqual({ type: "last_days", days: 14 });
    expect(runs[0]!.defaulted).toEqual(["size", "period"]);
  });

  test("a refusal through `cannot` comes back as the model's words, and nothing runs", async () => {
    const text = "Holder counts aren't in the data. I can test a volume spike instead.";
    const { fetch } = fakeFetch([toolReply({ token: "BONK", source: "", summary: [], assumptions: [], cannot: text })]);
    const { req, runs } = request(fetch, [noData]);
    expect(await writeScript(req)).toEqual({ kind: "cannot", text });
    expect(runs).toHaveLength(0);
  });

  test("a script_error goes back to the model with its text, and the fixed script runs", async () => {
    const error = "At 2026-03-04 05:00 UTC the script threw ReferenceError: sma is not defined";
    const { fetch, sent } = fakeFetch([toolReply(script(), "toolu_1"), toolReply(script({ summary: ["Fixed."] }), "toolu_2")]);
    const { req, runs, progress } = request(fetch, [scriptError(error), noData]);
    const written = await writeScript(req);

    expect(sent).toHaveLength(2);
    const second = sent[1]!.body.messages;
    // The assistant turn goes back unchanged, thinking signature included, then the error as the tool's result.
    expect(second[1]).toEqual({ role: "assistant", content: toolReply(script(), "toolu_1").content });
    const result = second[2]!.content;
    expect(result).toEqual([{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: expect.stringContaining(error) }]);
    expect(runs.map((r) => r.script.summary)).toEqual([["Buys at the first hour."], ["Fixed."]]);
    expect(written.kind === "ran" && written.outcome).toEqual(noData);
    expect(progress.map((p) => p.step)).toEqual(["write", "fix"]);
  });

  test("stops after two fixes and reports the last script_error", async () => {
    const { fetch, sent } = fakeFetch([toolReply(script())]);
    const { req, runs, progress } = request(fetch, [scriptError("At 2026-03-04 05:00 UTC the script ran out of time")]);
    const written = await writeScript(req);

    expect(sent).toHaveLength(1 + MAX_FIXES);
    expect(runs).toHaveLength(1 + MAX_FIXES);
    expect(written.kind === "ran" && !written.outcome.ok && written.outcome.error.code).toBe("script_error");
    expect(progress.map((p) => p.step)).toEqual(["write", "fix", "fix"]);
  });

  test("the key goes only to api.anthropic.com, in its header, and never to the run or the progress", async () => {
    const { fetch, sent } = fakeFetch([toolReply(script())]);
    const { req, runs, progress } = request(fetch, [scriptError("At 2026-03-04 05:00 UTC the script threw")]);
    await writeScript(req);

    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) {
      expect(s.url).toBe(MESSAGES_URL);
      expect(new URL(s.url).host).toBe("api.anthropic.com");
      expect(s.headers.get("x-api-key")).toBe(KEY);
      expect(JSON.stringify(s.body)).not.toContain(KEY);
    }
    expect(JSON.stringify(runs)).not.toContain(KEY);
    expect(JSON.stringify(progress)).not.toContain(KEY);
  });
});
