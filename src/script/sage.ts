import type { Period, Script, Size } from "../core/strategy";

export interface SageIdea {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly keywords: readonly (readonly string[])[];
  readonly script: Script;
}

const SIZE: Size = { amount: 1000, currency: "USD" };
const PERIOD_90: Period = { type: "last_days", days: 90 };

export const SAGE_IDEAS: readonly SageIdea[] = [
  {
    id: "doji-day-low",
    label: "Doji at the day's low",
    prompt: "Buy WIF after a doji at the day's low, sell at +18% or 8% stop",
    keywords: [
      ["doji"],
      ["day", "low"],
      ["candle", "pattern"],
      ["indecision", "low"],
    ],
    script: {
      token: "WIF",
      source: `export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const range = bar.high - bar.low;
  const body = Math.abs(bar.close - bar.open);
  const dayLow = t.ta.lowest(24).value;
  const isDoji = range > 0 && body / range <= 0.18;
  const nearLow = dayLow > 0 && bar.low <= dayLow * 1.015;
  if (t.position === null && isDoji && nearLow) {
    t.buy({ tag: "doji at day low" });
  }
  t.sellLimit({ fromEntry: 18 }, { tag: "take profit +18%" });
  t.sellStop({ fromEntry: -8 }, { tag: "8% stop" });
}
`,
      summary: [
        "Looks for a doji hour whose body is at most 18% of its high-to-low range.",
        "Buys at the next open when that doji prints within 1.5% of the 24-hour low.",
        "Sells everything at +18% above entry or stops out at -8%.",
      ],
      assumptions: [
        "A doji is an hourly candle with body <= 18% of its total range.",
        "The day's low is the lowest low of the last 24 closed hours.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "yesterday-high-breakout",
    label: "Yesterday's high breakout",
    prompt: "Buy POPCAT when it breaks yesterday's high, 12% trailing stop",
    keywords: [
      ["yesterday", "high"],
      ["yesterday", "breakout"],
      ["prior", "day", "high"],
      ["daily", "high", "break"],
    ],
    script: {
      token: "POPCAT",
      source: `export default function onBar(t) {
  const yesterday = t.daily.at(0);
  if (yesterday === undefined) return;
  if (t.position === null && yesterday.high > 0) {
    t.buyStop(yesterday.high, { tag: "yesterday high" });
  }
  t.trailingStop(12, { tag: "12% trail" });
}
`,
      summary: [
        "Reads the high of the most recently closed UTC day from daily bars.",
        "Places a buy stop at yesterday's high whenever flat.",
        "Protects every position with a 12% trailing stop.",
      ],
      assumptions: [
        "Yesterday means the last closed UTC day in t.daily.",
        "Re-enters on each new breakout after a stop-out.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "volume-green-close",
    label: "Volume spike + green close",
    prompt: "Buy BONK on a green hour with 3x average volume, sell a day later or 10% down",
    keywords: [
      ["volume", "green"],
      ["volume", "spike"],
      ["3x", "volume"],
      ["unusual", "volume"],
    ],
    script: {
      token: "BONK",
      source: `export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const avgVol = t.ta.sma(24, "volume").at(1);
  const green = bar.close > bar.open;
  if (t.position === null && green && avgVol > 0 && bar.volume > 3 * avgVol) {
    t.buy({ tag: "volume spike" });
  }
  t.sellStop({ fromEntry: -10 }, { tag: "10% stop" });
  if (t.position !== null && t.now - t.position.openedAt >= 24 * 3600) {
    t.sell({ tag: "24h exit" });
  }
}
`,
      summary: [
        "Compares each closed hour's volume to the 24-hour average before it.",
        "Buys at the next open after a green hour with over 3x average volume.",
        "Exits 24 hours after entry or on a 10% stop loss.",
      ],
      assumptions: [
        "Average volume is the 24-hour simple moving average prior to the signal bar.",
        "A green hour closes strictly above its open.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "scale-in-red-days",
    label: "Scale into BONK on red days",
    prompt: "Scale into BONK with $250 on each red day, sell all at +20% or 12% stop",
    keywords: [
      ["scale", "red"],
      ["scale", "dip"],
      ["scale", "into"],
      ["dca", "red"],
      ["red", "days"],
    ],
    script: {
      token: "BONK",
      source: `let lastBuyDay = -1;

export default function onBar(t) {
  const day = t.daily.at(0);
  if (day === undefined) return;
  const isRedDay = day.close < day.open;
  const buys = t.position === null ? 0 : t.position.buys;
  if (isRedDay && day.time !== lastBuyDay && buys < 4) {
    lastBuyDay = day.time;
    t.buy({ usd: 250, tag: "red day scale-in" });
  }
  if (t.position !== null) {
    t.sellLimit({ fromEntry: 20 }, { tag: "take profit +20%" });
    t.sellStop({ fromEntry: -12 }, { tag: "12% stop" });
  }
}
`,
      summary: [
        "Checks each closed UTC day and buys $250 whenever the day closed red.",
        "Scales in up to 4 tranches ($1,000 total) per position.",
        "Sells the full position at +20% above average entry or -12% stop.",
      ],
      assumptions: [
        "Each tranche spends $250 using sized { usd } buys.",
        "At most one tranche is bought per closed red UTC day.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "sunday-dip-tuesday-sell",
    label: "Weekend dip, Tuesday exit",
    prompt: "Buy WIF on Sunday dips below the 48h average, sell on Tuesday",
    keywords: [
      ["sunday"],
      ["weekend", "dip"],
      ["day", "of", "week"],
      ["monday"],
      ["tuesday"],
    ],
    script: {
      token: "WIF",
      source: `export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const dow = new Date(t.now * 1000).getUTCDay();
  const avg = t.ta.sma(48).value;
  if (t.position === null && dow === 0 && avg > 0 && bar.close < avg) {
    t.buy({ tag: "sunday dip" });
  }
  if (t.position !== null && dow === 2) {
    t.sell({ tag: "tuesday exit" });
  }
  t.sellStop({ fromEntry: -10 }, { tag: "10% stop" });
}
`,
      summary: [
        "Buys on Sunday UTC when price closes below the 48-hour simple average.",
        "Sells at the open on Tuesday UTC.",
        "Caps downside with a 10% stop loss.",
      ],
      assumptions: [
        "Days of the week are evaluated in UTC.",
        "Only one position is held at a time.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "us-open-hour-effect",
    label: "US session open momentum",
    prompt: "Buy JUP at 14:00 UTC when above its 20h EMA, sell 8 hours later",
    keywords: [
      ["hour", "of", "day"],
      ["14:00"],
      ["us", "open"],
      ["session", "open"],
      ["utc"],
    ],
    script: {
      token: "JUP",
      source: `export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const hour = new Date(t.now * 1000).getUTCHours();
  const ema = t.ta.ema(20).value;
  if (t.position === null && hour === 14 && ema > 0 && bar.close > ema && bar.close > bar.open) {
    t.buy({ tag: "14:00 UTC open" });
  }
  if (t.position !== null && t.now - t.position.openedAt >= 8 * 3600) {
    t.sell({ tag: "8h session close" });
  }
  t.sellStop({ fromEntry: -6 }, { tag: "6% stop" });
}
`,
      summary: [
        "Enters at 14:00 UTC when the prior hour closed green above the 20-hour EMA.",
        "Closes the trade 8 hours later at 22:00 UTC.",
        "Uses a 6% protective stop loss.",
      ],
      assumptions: [
        "14:00 UTC approximates the US equity market open.",
        "Requires a green prior candle above the 20-hour EMA.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "rsi-bollinger-combo",
    label: "RSI + Bollinger confluence",
    prompt: "Buy WIF when RSI is under 32 and price closes below the lower Bollinger band",
    keywords: [
      ["rsi", "bollinger"],
      ["bollinger", "rsi"],
      ["oversold", "bollinger"],
      ["confluence"],
    ],
    script: {
      token: "WIF",
      source: `function bollinger(t, period, mult) {
  const mid = t.ta.sma(period).value;
  if (Number.isNaN(mid)) return null;
  let sumSq = 0;
  for (let i = 0; i < period; i++) {
    const b = t.bars.at(i);
    if (b === undefined) return null;
    const d = b.close - mid;
    sumSq += d * d;
  }
  const sd = Math.sqrt(sumSq / period);
  return { mid, lower: mid - mult * sd, upper: mid + mult * sd };
}

export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const rsi = t.ta.rsi(14).value;
  const bb = bollinger(t, 20, 2);
  if (bb === null) return;
  if (t.position === null && rsi < 32 && bar.close < bb.lower) {
    t.buy({ tag: "rsi + lower bb" });
  }
  if (t.position !== null && bar.close >= bb.mid) {
    t.sell({ tag: "mean reversion" });
  }
  t.sellStop({ fromEntry: -10 }, { tag: "10% stop" });
}
`,
      summary: [
        "Computes a 20-hour Bollinger band (2 standard deviations) alongside 14-hour RSI.",
        "Buys when RSI is under 32 and the candle closes below the lower band.",
        "Sells when price reverts to the 20-hour middle band, or stops at -10%.",
      ],
      assumptions: [
        "Bollinger bands use population standard deviation over 20 hourly closes.",
        "Mean reversion exits at the open after closing at or above the middle band.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "trailing-after-2x",
    label: "Trailing stop after 2x",
    prompt: "Buy POPCAT on a 20/50 EMA cross, then arm a 12% trailing stop after 2x",
    keywords: [
      ["trailing", "2x"],
      ["trail", "2x"],
      ["after", "2x"],
      ["arm", "trailing"],
    ],
    script: {
      token: "POPCAT",
      source: `export default function onBar(t) {
  const fast = t.ta.ema(20);
  const slow = t.ta.ema(50);
  if (t.position === null && t.ta.crossover(fast, slow)) {
    t.buy({ tag: "20/50 ema cross" });
  }
  if (t.position !== null) {
    if (t.position.high >= t.position.entryPrice * 2) {
      t.trailingStop(12, { tag: "12% trail after 2x" });
    } else {
      t.sellStop({ fromEntry: -15 }, { tag: "15% initial stop" });
    }
  }
}
`,
      summary: [
        "Buys when the 20-hour EMA crosses above the 50-hour EMA.",
        "Holds with a 15% initial stop until price reaches 2x the entry price.",
        "Once 2x is reached, switches to a 12% trailing stop from the high.",
      ],
      assumptions: [
        "2x is measured using the position's highest price since entry.",
        "Before 2x, only the 15% initial stop is active.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
  {
    id: "fast-rsi-scalp",
    label: "Tight RSI scalp",
    prompt: "Scalp WIF when 6h RSI drops under 25, sell +4% or -2.5%",
    keywords: [
      ["scalp"],
      ["quick", "rsi"],
      ["tight", "stop"],
      ["minute", "scalp"],
    ],
    script: {
      token: "WIF",
      source: `export default function onBar(t) {
  const rsi = t.ta.rsi(6).value;
  if (t.position === null && rsi < 25) {
    t.buy({ tag: "6h rsi < 25" });
  }
  t.sellLimit({ fromEntry: 4 }, { tag: "scalp +4%" });
  t.sellStop({ fromEntry: -2.5 }, { tag: "scalp -2.5%" });
}
`,
      summary: [
        "Watches a fast 6-hour RSI over the last 30 days.",
        "Buys whenever the 6-hour RSI drops below 25.",
        "Takes profit at +4% or cuts losses at -2.5%.",
      ],
      assumptions: [
        "Uses a 6-hour RSI for rapid oversold entries.",
        "Exits rest as limit and stop orders on every bar.",
      ],
      size: SIZE,
      period: { type: "last_days", days: 30 },
    },
  },
  {
    id: "atr-volatility-breakout",
    label: "ATR volatility breakout",
    prompt: "Buy JUP on an ATR volatility breakout above the 20h EMA, sell on pullback",
    keywords: [
      ["atr"],
      ["volatility", "breakout"],
      ["keltner"],
    ],
    script: {
      token: "JUP",
      source: `export default function onBar(t) {
  const bar = t.bar;
  if (bar === undefined) return;
  const ema = t.ta.ema(20).value;
  const atr = t.ta.atr(14).value;
  if (Number.isNaN(ema) || Number.isNaN(atr)) return;
  if (t.position === null && bar.close > ema + 1.5 * atr) {
    t.buy({ tag: "atr breakout" });
  }
  if (t.position !== null) {
    t.sellStop(t.position.high - 2.5 * atr, { tag: "2.5x atr trail" });
  }
}
`,
      summary: [
        "Buys when an hourly close breaks more than 1.5x ATR(14) above the 20-hour EMA.",
        "Trails the position 2.5x ATR(14) below the highest price since entry.",
      ],
      assumptions: [
        "ATR uses Wilder's 14-hour average true range.",
        "The trailing stop recalculates on each closed hour.",
      ],
      size: SIZE,
      period: PERIOD_90,
    },
  },
];

/** Default suggestion chips shown in Sage mode. */
export const SAGE_FEATURED_IDS: readonly string[] = [
  "doji-day-low",
  "scale-in-red-days",
  "rsi-bollinger-combo",
  "fast-rsi-scalp",
];

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9:/%]+/g, " ").trim();
}

/** Matches a plain-language prompt to a curated Sage showcase idea, or null when nothing matches. */
export function matchSagePrompt(input: string): SageIdea | null {
  const norm = normalize(input);
  if (norm.length < 3) return null;

  // Exact or near-exact prompt match first.
  for (const idea of SAGE_IDEAS) {
    if (normalize(idea.prompt) === norm || normalize(idea.label) === norm) return idea;
  }

  let best: SageIdea | null = null;
  let bestScore = 0;

  for (const idea of SAGE_IDEAS) {
    let score = 0;
    for (const group of idea.keywords) {
      if (group.every((kw) => norm.includes(kw))) {
        score = Math.max(score, group.length * 10 + group.join("").length);
      }
    }
    if (score > 0 && norm.includes(idea.script.token.toLowerCase())) {
      score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      best = idea;
    }
  }

  return best;
}
