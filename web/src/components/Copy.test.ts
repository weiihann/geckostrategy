import { describe, expect, test } from "bun:test";
import { periodFor } from "./Copy";

describe("periodFor", () => {
  const now = new Date("2026-12-04T18:37:00Z");

  test("a copy started from a row takes the shortest period that holds the wallet's newest buy", () => {
    expect(periodFor(Date.parse("2026-12-01T20:46:57Z"), now)).toBe(7);
    expect(periodFor(Date.parse("2026-11-27T23:59:00Z"), now)).toBe(14);
    expect(periodFor(Date.parse("2026-11-21T00:00:00Z"), now)).toBe(14);
    expect(periodFor(Date.parse("2026-11-20T23:59:00Z"), now)).toBe(30);
    expect(periodFor(Date.parse("2026-11-05T00:00:00Z"), now)).toBe(30);
  });
});
