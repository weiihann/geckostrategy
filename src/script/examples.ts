import type { Period, Script, Size } from "../core/strategy";
import { parseStrategy } from "../parse/parse";
import { completePlan } from "./templates";

/**
 * Scripts on tokens in the demo bundle, so the app shows a script run with no model key. The RSI and the average
 * cross are what the parser builds from their prompts, with no model. The others are hand-written for prompts the
 * parser cannot read, examples a person wrote against the toolkit, not a model's output.
 */
export interface ExampleScript {
  /** What a trader would type for it. */
  readonly prompt: string;
  readonly script: Script;
}

const SIZE: Size = { amount: 1000, currency: "USD" };
const PERIOD: Period = { type: "last_days", days: 90 };

/** The script the parser builds from `prompt`. An example that stops being a template is a bug, so it throws. */
function fromPrompt(prompt: string): ExampleScript {
  const parsed = parseStrategy(prompt, { now: new Date("2026-12-02T00:00:00Z") });
  const done = completePlan(parsed.draft, parsed.assumed);
  if (!done.ok || done.plan.kind !== "script" || parsed.refusals.length > 0) throw new Error(`The example "${prompt}" no longer reads as a template.`);
  return { prompt, script: done.plan.script };
}

export const EXAMPLE_SCRIPTS: readonly ExampleScript[] = [
  fromPrompt("Buy WIF when the hourly RSI drops under 30, sell when it gets back above 50."),
  fromPrompt("Buy JUP when the 20-hour average crosses above the 50-hour average, sell when it crosses back below."),
  {
    prompt: "Buy POPCAT when it breaks its 7-day high, with a 15% trailing stop, every time.",
    script: {
      token: "POPCAT",
      source: `export default function onBar(t) {
  const high = t.ta.highest(7 * 24).value;
  if (t.position === null && high > 0) t.buyStop(high, { tag: "breakout" });
  t.trailingStop(15, { tag: "trailing stop" });
}
`,
      summary: [
        "Watches the highest price of the last 168 closed hourly bars.",
        "Buys when the price rises past that high, or at the open when it opens above it.",
        "Sells everything when the price falls 15% below the highest price since the buy.",
        "After a sale, waits for the next break of the 7-day high.",
      ],
      assumptions: ["The 7-day high is the highest hourly high of the 168 closed hours before each hour.", "Re-enters on every new break, not just the first."],
      size: SIZE,
      period: PERIOD,
    },
  },
  {
    prompt: "Buy BONK after a green hour with 3x its usual volume, sell a day later or 10% down.",
    script: {
      token: "BONK",
      source: `export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const usual = t.ta.sma(24, "volume").at(1);
  if (t.position === null && bar.close > bar.open && bar.volume > 3 * usual) t.buy({ tag: "volume spike" });
  t.sellStop({ fromEntry: -10 }, { tag: "10% stop" });
  if (t.position !== null && t.now - t.position.openedAt >= 24 * 3600) t.sell({ tag: "a day later" });
}
`,
      summary: [
        "Compares each closed hour's volume with the average of the 24 hours before it.",
        "Buys at the next open after a green hour that traded over 3 times that average.",
        "Sells everything if the price falls 10% below the entry.",
        "Otherwise sells everything 24 hours after the buy.",
      ],
      assumptions: [
        "Usual volume means the average hourly volume of the previous 24 hours.",
        "A green hour closed above its open.",
        "The stop is 10% below the average entry price.",
      ],
      size: SIZE,
      period: PERIOD,
    },
  },
];
