import { describe, expect, test } from "bun:test";
import { classifyWhatIfCell } from "./WhatIfGrid";

describe("WhatIf cell color rule", () => {
  test("a loss that beat a worse buy-and-hold still paints red, with the beat-holding marker", () => {
    expect(classifyWhatIfCell(-15.7, -36.2)).toEqual({ tone: "loss", beatsHold: true });
    expect(classifyWhatIfCell(-0.1, -50)).toEqual({ tone: "loss", beatsHold: true });
  });

  test("a loss that lagged buy-and-hold paints red without the beat-holding marker", () => {
    expect(classifyWhatIfCell(-42.2, -32.7)).toEqual({ tone: "loss", beatsHold: false });
    expect(classifyWhatIfCell(-10, 25)).toEqual({ tone: "loss", beatsHold: false });
  });

  test("a gain paints green whether it beat or trailed buy-and-hold", () => {
    expect(classifyWhatIfCell(18.5, 10.0)).toEqual({ tone: "gain", beatsHold: true });
    expect(classifyWhatIfCell(12.0, 40.0)).toEqual({ tone: "gain", beatsHold: false });
  });

  test("a flat 0% cell paints neutral, and only marks beating hold when holding lost", () => {
    expect(classifyWhatIfCell(0, -20)).toEqual({ tone: "flat", beatsHold: true });
    expect(classifyWhatIfCell(-0, -20)).toEqual({ tone: "flat", beatsHold: true });
    expect(classifyWhatIfCell(0, 0)).toEqual({ tone: "flat", beatsHold: false });
    expect(classifyWhatIfCell(0, 15)).toEqual({ tone: "flat", beatsHold: false });
  });

  test("tying buy-and-hold does not mark as beating hold", () => {
    expect(classifyWhatIfCell(12.5, 12.5)).toEqual({ tone: "gain", beatsHold: false });
    expect(classifyWhatIfCell(-12.5, -12.5)).toEqual({ tone: "loss", beatsHold: false });
  });
});
