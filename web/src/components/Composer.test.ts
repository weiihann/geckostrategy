import { describe, expect, test } from "bun:test";
import { shouldShowGhost, segments, statusText, type ComposerFocus } from "./Composer";
import { parseStrategy } from "../../../src/parse";
import type { ParseResult } from "../../../src/core/parse";

describe("shouldShowGhost", () => {
  const active: ComposerFocus = { focused: true, dirty: true, caretAtEnd: true };
  const base = { value: "Buy WIF when", sageMode: false, settled: false, hasRefusals: false };

  test("shows ghost text while focused, edited, and caret is at the end", () => {
    expect(shouldShowGhost(active, base)).toBe(true);
  });

  test("hides ghost text when unfocused or not yet edited", () => {
    expect(shouldShowGhost({ ...active, focused: false }, base)).toBe(false);
    expect(shouldShowGhost({ ...active, dirty: false }, base)).toBe(false);
    expect(shouldShowGhost({ ...active, caretAtEnd: false }, base)).toBe(false);
  });

  test("never shows ghost text over a finished result, in sage mode, on empty input, or with refusals", () => {
    expect(shouldShowGhost(active, { ...base, settled: true })).toBe(false);
    expect(shouldShowGhost(active, { ...base, sageMode: true })).toBe(false);
    expect(shouldShowGhost(active, { ...base, value: "   " })).toBe(false);
    expect(shouldShowGhost(active, { ...base, hasRefusals: true })).toBe(false);
  });
});

describe("a Copy line in the composer", () => {
  const active: ComposerFocus = { focused: true, dirty: true, caretAtEnd: true };
  const line = `Copy ${"CgeUtd1oycfGZHGgYetT7uB1S1mjRNjN2RJHozRNmVVr"}`;
  const parsed: ParseResult = parseStrategy(line, { now: new Date("2026-12-04T00:00:00Z") });

  test("the rule reader can't read the address, so the line is a command and carries no marks", () => {
    expect(parsed.refusals.length + parsed.unread.length).toBeGreaterThan(0);
    expect(segments(line, parsed)).toEqual([]);
  });

  test("the status says where Enter takes it, in the composer's own words", () => {
    expect(statusText(line, parsed, true)).toBe("Opens Copy a wallet for CgeU…mVVr");
  });

  test("no ghost suggestion is offered on a Copy line", () => {
    expect(shouldShowGhost(active, { value: line, sageMode: false, settled: false, hasRefusals: false, isCopy: true })).toBe(false);
    expect(shouldShowGhost(active, { value: "Buy WIF when", sageMode: false, settled: false, hasRefusals: false })).toBe(true);
  });
});
