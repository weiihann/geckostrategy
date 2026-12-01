// Wallet replay: the trader's real entries under a spec's exits, with the pool's fee and impact.
import type { Spec } from "../core/spec";
import type { ExitReason, ReplayPair, ReplayResult } from "../core/types";
import { simulateExits } from "../engine/exits";
import { priceFill } from "../engine/fills";
import { allWalletTrades, poolOhlcv, walletPnl, type PoolAddress, type TokenAddress, type WalletAddress, type WalletTrade } from "../ingest/coingecko";
import type { Service } from "./service";

const SOL = "So11111111111111111111111111111111111111112";
const DAY = 86_400_000;
const MAX_ENTRIES = 30;

/** A wallet buy of a token with SOL. */
interface Entry {
  trade: WalletTrade;
  pool: PoolAddress;
  token: TokenAddress;
  sizeSol: number;
  tokens: number;
  priceSol: number;
}

/** SOL the wallet got back for each entry, matching every sell to the oldest open buy of the same token. */
function matchRoundTrips(entries: readonly Entry[], sells: readonly WalletTrade[]): Map<string, number> {
  const proceeds = new Map<string, number>();
  const open = new Map<string, { entry: Entry; tokens: number }[]>();
  for (const e of entries) open.set(e.token, [...(open.get(e.token) ?? []), { entry: e, tokens: e.tokens }]);
  for (const s of sells) {
    const queue = open.get(s.fromToken) ?? [];
    const solPerToken = s.toAmount / s.fromAmount;
    let tokensLeft = s.fromAmount;
    while (tokensLeft > 0 && queue.length > 0) {
      const head = queue[0]!;
      const closed = Math.min(head.tokens, tokensLeft);
      proceeds.set(head.entry.trade.id, (proceeds.get(head.entry.trade.id) ?? 0) + closed * solPerToken);
      head.tokens -= closed;
      if (head.tokens <= 0) queue.shift();
      tokensLeft -= closed;
    }
  }
  return proceeds;
}

/**
 * The rule's exit legs on one entry. Candles run from the entry through the time stop.
 * Each leg fills on the bar after the one that triggered it, at that bar's open.
 */
async function ruleExit(
  service: Service,
  args: { entry: Entry; spec: Spec },
): Promise<{ exitAt: number | null; ruleSol: number; afterSlippageSol: number; reason: ExitReason | null }> {
  const { entry, spec } = args;
  const horizon = (entry.trade.ts + (spec.exits.time_stop_bars + 2) * 60_000) / 1000;
  const candles = await poolOhlcv(service.client, {
    pool: entry.pool,
    timeframe: "minute",
    beforeTimestamp: horizon,
    limit: 1000,
    currency: "token",
  });
  const unchanged = { exitAt: null, ruleSol: entry.sizeSol, afterSlippageSol: entry.sizeSol, reason: null };
  if (candles.kind === "error") return unchanged;
  // The API lists candles newest first. The rule walks forward from the entry minute.
  const bars = candles.data
    .filter((c) => c[0] * 1000 >= entry.trade.ts - 60_000)
    .map((c) => ({ ts: c[0] * 1000, open: c[1], close: c[4] }))
    .sort((a, b) => a.ts - b.ts);
  if (bars.length < 2) return unchanged;

  const signals = simulateExits({ bar: 0, price: entry.priceSol }, bars, spec.exits);
  let ruleSol = 0;
  let afterSlippageSol = 0;
  let exitAt: number | null = null;
  let reason: ExitReason | null = null;
  // A leg still open at the data edge is a mark, not an exit. The entry then counts as still holding.
  let complete = true;
  for (const signal of signals) {
    const tokens = entry.tokens * signal.share;
    const fillBar = bars[signal.bar + 1];
    // A signal on the last bar has no later bar to fill on. The leg is valued at that close, as the engine does.
    if (fillBar === undefined) {
      complete = false;
      ruleSol += tokens * bars[signal.bar]!.close;
      afterSlippageSol += tokens * bars[signal.bar]!.close;
      continue;
    }
    const fillTs = fillBar.ts;
    exitAt = fillTs;
    reason = signal.reason;
    ruleSol += tokens * fillBar.open;
    // The engine's pricer reads the 15 minutes of real trades before the fill, so a replay prices as a backtest does.
    const fill = await priceFill({ pool: entry.pool, side: "sell", tokens, ts: fillTs, client: service.client });
    afterSlippageSol += tokens * fill.price_sol;
  }
  return complete ? { exitAt, ruleSol, afterSlippageSol, reason } : { exitAt: null, ruleSol, afterSlippageSol, reason: null };
}

export async function replayWallet(
  service: Service,
  args: { wallet: WalletAddress; spec: Spec; specHash: string; days: number },
): Promise<ReplayResult> {
  const { client } = service;
  const to = Date.now();
  const from = to - args.days * DAY;

  const trades = await allWalletTrades(client, { wallet: args.wallet, from, to, maxPages: 20 });
  if (trades.kind === "error") throw new Error(`wallet trades returned status ${trades.status}`);
  const pnl = await walletPnl(client, { wallet: args.wallet });

  const swaps = trades.data.items.filter((t) => t.fromToken === SOL || t.toToken === SOL);
  const entries: Entry[] = swaps
    .filter((t) => t.kind === "buy" && t.fromToken === SOL)
    .map((t) => ({ trade: t, pool: t.pool, token: t.toToken, sizeSol: t.fromAmount, tokens: t.toAmount, priceSol: t.fromAmount / t.toAmount }));
  const sells = swaps.filter((t) => t.kind === "sell" && t.toToken === SOL);
  // The newest entries only, so a bot wallet with hundreds of swaps cannot run up credits and minutes.
  const newest = entries.slice(-MAX_ENTRIES);
  const sellsAfter = sells.filter((s) => s.ts >= (newest[0]?.trade.ts ?? 0));
  const proceeds = matchRoundTrips(newest, sellsAfter);

  const pairs: ReplayPair[] = [];
  for (const entry of newest) {
    const real = proceeds.get(entry.trade.id);
    const rule = await ruleExit(service, { entry, spec: args.spec });
    pairs.push({
      pool: entry.pool,
      token: entry.token,
      entered_at: entry.trade.ts,
      size_sol: entry.sizeSol,
      real_exit_at: real === undefined ? null : (sells.find((s) => s.fromToken === entry.token && s.ts > entry.trade.ts)?.ts ?? null),
      real_exit_sol: real ?? null,
      rule_exit_at: rule.exitAt,
      rule_exit_sol: rule.ruleSol,
      exit_reason: rule.reason,
      after_slippage_sol: rule.afterSlippageSol,
      saved: rule.exitAt !== null && real !== undefined && rule.afterSlippageSol > real,
    });
  }

  // Totals count only entries both sides closed, so all three figures describe the same realized trades.
  const closed = pairs.filter((p) => p.real_exit_sol !== null && p.rule_exit_at !== null);
  const sum = (pick: (p: ReplayPair) => number) => closed.reduce((a, p) => a + pick(p) - p.size_sol, 0);
  return {
    wallet: args.wallet,
    spec_hash: args.specHash,
    window: { from: new Date(from).toISOString().slice(0, 10), to: new Date(to).toISOString().slice(0, 10) },
    you_sol: sum((p) => p.real_exit_sol ?? 0),
    rule_sol: sum((p) => p.rule_exit_sol),
    after_slippage_sol: sum((p) => p.after_slippage_sol),
    coin_gecko_pnl:
      pnl.kind === "ok"
        ? { realized_usd: pnl.data.realizedUsd, unrealized_usd: pnl.data.unrealizedUsd }
        : { realized_usd: null, unrealized_usd: null },
    trades: pairs,
    saved_count: pairs.filter((p) => p.saved).length,
  };
}
