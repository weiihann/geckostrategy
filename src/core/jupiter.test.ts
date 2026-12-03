import { describe, expect, test } from "bun:test";
import { JupiterModeSchema, jupiterModeOf } from "./jupiter";

describe("JupiterModeSchema", () => {
  test("names live, rehearsal and mock, and nothing else", () => {
    expect(JupiterModeSchema.options).toEqual(["live", "rehearsal", "mock"]);
    for (const mode of JupiterModeSchema.options) expect(JupiterModeSchema.parse(mode)).toBe(mode);
    for (const unknown of ["Live", "REHEARSAL", "paper", "test", "live "]) expect(JupiterModeSchema.safeParse(unknown).success).toBe(false);
  });
});

describe("jupiterModeOf", () => {
  test("reads each mode from JUPITER_MODE", () => {
    expect(jupiterModeOf("live")).toBe("live");
    expect(jupiterModeOf("rehearsal")).toBe("rehearsal");
    expect(jupiterModeOf("mock")).toBe("mock");
  });

  test("an unset or blank JUPITER_MODE is mock, so no deployment places orders by leaving it out", () => {
    expect(jupiterModeOf(undefined)).toBe("mock");
    expect(jupiterModeOf("")).toBe("mock");
    expect(jupiterModeOf("  ")).toBe("mock");
  });

  test("an unknown value refuses to start and names the modes it takes", () => {
    expect(() => jupiterModeOf("paper")).toThrow('JUPITER_MODE must be one of live, rehearsal, mock; it is "paper".');
  });
});
