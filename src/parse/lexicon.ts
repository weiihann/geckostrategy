import { stem } from "./tokens";

export const CONNECTORS = new Set(["and", "then", "or", "also", "but"]);
/**
 * Words that carry no rule, such as "I want to", "into", "per trade". They are read, never unread. `at` is not
 * here: on its own it opens a level, as in "sell at $0.18".
 */
export const FILLER = new Set([
  "i", "id", "i'd", "im", "i'm", "we", "our", "want", "wanna", "would", "like", "to", "please", "can", "could", "you",
  "help", "me", "my", "mine", "lets", "let's", "let", "us", "ok", "okay", "so", "just", "only", "basically", "really",
  "the", "a", "an", "it", "its", "it's", "its'", "they", "them", "each", "one", "ones", "all", "everything", "on", "for",
  "into", "with", "of", "worth", "some", "more", "per", "trade", "trades", "bag", "position", "coin", "coins", "token",
  "tokens", "back", "out", "instead", "rather", "make", "makes", "change", "switch", "if", "when", "whenever", "while",
  "until", "after", "before", "that", "which", "should", "will", "shall",
  "happens", "happen", "occurs", "fires", "triggers", "profit", "profits", "using", "use", "uses", "size", "entry", "rule",
  "rules", "period", "hold", "dip",
  "as", "soon",
]);

export const SUBORDINATORS = new Set(["when", "if", "once", "whenever", "after", "until"]);

export const BUY_VERBS = new Set(["buy", "ape", "long", "enter", "accumulate", "dca", "stack", "grab", "bite"]);

export const SELL_VERBS = new Set(["sell", "exit", "dump", "trim", "offload", "close", "take", "tp"]);

export const STOP_VERBS = new Set(["stop", "stoploss", "stop-loss", "sl", "cut", "invalidation"]);

export const TRAIL_VERBS = new Set(["trailing", "trail", "ride"]);

export const SHORT_VERBS = new Set(["short", "shorting", "shorts", "shorted"]);

export const LEVERAGE_WORDS = new Set(["leverage", "leveraged", "margin", "perp", "perps", "perpetual", "perpetuals", "futures", "borrow"]);

export const INDICATORS = new Set([
  "rsi", "macd", "ema", "sma", "wma", "dma", "ma", "moving", "bollinger", "bb", "stochastic", "stoch", "ichimoku", "atr",
  "obv", "kdj", "cci", "mfi", "vwap", "keltner", "supertrend", "parabolic", "sar", "adx", "dmi", "pivot", "fib",
  "fibonacci", "elliott", "wyckoff", "support", "resistance", "trendline", "golden", "death",
]);

/** Words that name a candle on their own. A color or a streak counts only inside a condition: "closes green", "in a row". */
export const CANDLE_WORDS = new Set(["candle", "candles", "candlestick", "candlesticks", "doji", "dojis", "engulfing"]);

export const VOLUME_WORDS = new Set(["volume", "vol", "volumes", "liquidity"]);

export const HOLDER_WORDS = new Set(["holders", "holder", "whales", "whale", "dev", "developer", "developers", "team", "unlock", "unlocks"]);

export const NEWS_WORDS = new Set(["news", "sentiment", "hype", "fear", "greed", "social", "twitter", "influencer", "influencers", "trending", "buzz"]);

export const COPULAS = new Set(["is", "are", "was", "were", "would", "has", "have", "had", "gets", "get", "becomes", "become", "stands", "sits", "trades"]);

export const PRICE_SUBJECTS = new Set(["price", "prices"]);

export const CAP_SUBJECTS = new Set(["mcap", "marketcap", "market", "cap", "caps", "valuation", "mc"]);

export const PRONOUNS = new Set(["it", "its", "it's", "its'", "they", "them"]);

export const REPEAT_EVERY = new Set(["everytime", "always", "again", "repeatedly", "constantly"]);

export const REPEAT_ONCE = new Set(["once", "one-time", "single"]);

export const WINDOW_PREFIXES = new Set(["on", "in", "over", "during", "within", "for", "the", "last", "past", "this", "my", "of"]);

const phrases = (s: string): string[][] => s.split("|").map((p) => p.split(" ").map(stem));

/** `at` takes the op of its clause: a touch for a buy or a sell, `>=` for a take profit, `<=` for a stop. */
export const TOUCH_PHRASES = phrases("hit|reach|touch|cross|get to|go to|went to|arrive at|land at|come to|at|=");

export const BELOW_PHRASES = phrases(
  "drop to|dip to|fall to|dip under|drop under|fall under|dip below|drop below|fall below|go below|went below|go under|went under|go down to|went down to|break below|broke below|sink to|slide to|crash to|dump to|fall back to|pull back to|break down to|below|under|beneath|less than|<|<=",
);

export const ABOVE_PHRASES = phrases(
  "break above|broke above|break|broke|go above|went above|go over|went over|go past|went past|cross above|rise above|rose above|climb above|climbed above|climb to|climbed to|exceed|pass|surpass|above|over|past|beyond|greater than|more than|>|>=",
);

/** A fall by a percent, with no level. */
export const DOWN_PHRASES = phrases("drop|dropped|fall|fell|decline|dip|dipped|correct|pull back|pulled back|dump|crash|down|sink|slide|lose|-");

/** A rise by a percent, with no level. */
export const UP_PHRASES = phrases("pump|pumped|rise|rose|gain|jump|spike|moon|climb|climbed|increase|up|rally|surge|+");

export const PREPOSITION_COMPARATORS = new Set(["at", "under", "below", "above", "over", "beneath", "past", "beyond", "<", ">", "<=", ">=", "="]);

export const PORTION_WORDS = new Set(["half", "third", "thirds", "quarter", "fourth", "fourths", "fifth", "rest", "initials", "initial", "two", "three"]);

export const AT_START_PHRASES = new Set(["at the start", "at start", "at the beginning", "from the start", "from day one", "right away", "immediately", "from the beginning", "now", "right now", "asap", "at market", "at the market", "at market price", "at the current price", "straight away"]);

export const LAUNCH_PHRASES = new Set(["at launch", "since launch", "from launch", "at the launch", "since its launch", "from its launch", "since it launched"]);

/** "my average" and "average entry" are the trader's own cost, which a gain or a loss is measured from. */
export const COST_BEFORE = new Set(["my", "our", "cost"]);
export const COST_AFTER = new Set(["entry", "entries", "cost", "buy", "buys", "fill", "fills", "basis", "price"]);
