import { describe, expect, test } from "bun:test";
import { shouldShowGhost, type ComposerFocus } from "./Composer";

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
