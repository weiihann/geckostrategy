import type { Period, Script, Size } from "../core/strategy";

/**
 * Hand-written scripts for prompts the parser cannot read, on tokens in the demo bundle, so the app shows a script
 * run with no model key. They are examples a person wrote against the toolkit, not a model's output.
 */
export interface ExampleScript {
  /** What a trader would type for it. */
  readonly prompt: string;
  readonly script: Script;
}

const SIZE: Size = { amount: 1000, currency: "USD" };
const PERIOD: Period = { type: "last_days", days: 90 };

export const EXAMPLE_SCRIPTS: readonly ExampleScript[] = [
  {
    prompt: "Buy WIF when the hourly RSI drops under 30, sell when it gets back above 50.",
    script: {
      token: "WIF",
      source: `export default function onBar(t) {
  const rsi = t.ta.rsi(14).value;
  if (t.position === null && rsi < 30) t.buy({ tag: "rsi under 30" });
  if (t.position !== null && rsi > 50) t.sell({ tag: "rsi over 50" });
}
`,
      summary: [
        "At each hour's open, reads the 14-hour RSI of the hours that have closed.",
        "Buys at the open when nothing is held and the RSI is under 30.",
        "Sells everything at the open once the RSI is above 50.",
        "Buys again the next time the RSI falls under 30.",
      ],
      assumptions: ["The RSI is Wilder's, over 14 hourly closes.", "A buy waits until nothing is held, so positions never stack."],
      size: SIZE,
      period: PERIOD,
    },
  },
  {
    prompt: "Buy JUP when the 20-hour average crosses above the 50-hour average, sell when it crosses back below.",
    script: {
      token: "JUP",
      source: `export default function onBar(t) {
  const fast = t.ta.sma(20);
  const slow = t.ta.sma(50);
  if (t.position === null && t.ta.crossover(fast, slow)) t.buy({ tag: "golden cross" });
  if (t.position !== null && t.ta.crossunder(fast, slow)) t.sell({ tag: "death cross" });
}
`,
      summary: [
        "Tracks the simple averages of the last 20 and the last 50 hourly closes.",
        "Buys at the next open when the 20-hour average closes above the 50-hour one, after being at or below it.",
        "Sells everything at the next open when it closes back below.",
        "Trades every cross, so it can buy and sell many times.",
      ],
      assumptions: ["The averages use closes of hourly bars.", "A cross counts on the bar it happens, judged at that bar's close."],
      size: SIZE,
      period: PERIOD,
    },
  },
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
