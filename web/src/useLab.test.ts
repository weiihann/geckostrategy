import { describe, expect, test } from "bun:test";
import { complete } from "../../src/core/strategy";
import { parseStrategy } from "../../src/parse";
import { routeOf } from "./useLab";

const now = new Date("2026-12-02T00:00:00Z");

function route(text: string, hasKey: boolean) {
  const parsed = parseStrategy(text, { now });
  return routeOf(text, parsed, complete(parsed.draft), hasKey);
}

describe("routeOf", () => {
  test("a refused part goes to Claude with a key, and asks for one without", () => {
    expect(route("Buy BONK when holders double", true).kind).toBe("write");
    expect(route("Buy BONK when holders double", false).kind).toBe("key");
  });

  test("a rule the parser can't finish goes to Claude with a key, and asks for one without", () => {
    expect(parseStrategy("Buy WIF", { now }).refusals).toEqual([]);
    expect(route("Buy WIF", true).kind).toBe("write");
    expect(route("Buy WIF", false).kind).toBe("key");
  });

  test("a finished rule with skipped words runs as a rule, with a key too, and names the words", () => {
    const r = route("Buy WIF when it hits $0.20 please and thank you kindly, sell at $0.26", true);
    expect(r.kind).toBe("rule");
    expect(r.kind === "rule" && r.unread.length).toBeGreaterThan(0);
  });

  test("a readable rule with \"lol\" and no key runs as a rule", () => {
    const r = route("buy wif when it hits 0.2 lol", false);
    expect(r).toMatchObject({ kind: "rule", unread: ["lol"], strategy: { token: expect.any(String), entry: { type: "price", usd: 0.2 } } });
  });
});
