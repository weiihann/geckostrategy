/**
 * Server-side HTML meta tag injection for shared run links (`/?run=<id>`).
 * Reads stored runs through a narrow zod boundary and escapes every injected string.
 */
import { z } from "zod";
import { compactUsd, pct, priceText, shortId, usdAmount } from "../core/format";
import { PlanSchema, type Entry, type Exit, type Plan, type Strategy } from "../core/strategy";
import { durationText, gainText, scheduleText, signalPhrase } from "../parse/render";
import type { SavedStore } from "./store";

export interface ShareMeta {
  readonly title: string;
  readonly description: string;
}

export const DEFAULT_SHARE_META: ShareMeta = {
  title: "GeckoStrategy · test a trading idea on real Solana prices",
  description:
    "Type a trading idea in plain English. GeckoStrategy runs it on a Solana token's real price history from CoinGecko, after the fees and slippage the pool would have charged.",
};

const finite = z.number().finite();

const ShareRunSchema = z.object({
  token: z.object({ symbol: z.string().min(1) }),
  plan: PlanSchema,
  period: z.object({ from: finite, to: finite }),
  metrics: z.object({
    pnlUsd: finite,
    pnlPct: finite,
    holdPct: finite,
    feesUsd: finite,
    impactUsd: finite,
  }),
});

export type ShareRun = z.infer<typeof ShareRunSchema>;

const MAX_SUMMARY_CHARS = 120;

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function summarizeEntry(entry: Entry, sinceLaunch: boolean): string {
  switch (entry.type) {
    case "at_start":
      return sinceLaunch ? "Buy at launch" : "Buy at start";
    case "price":
      return entry.op === "<="
        ? `Buy when price drops to $${priceText(entry.usd)}`
        : entry.op === ">="
          ? `Buy when price rises above $${priceText(entry.usd)}`
          : `Buy at $${priceText(entry.usd)}`;
    case "market_cap":
      return `Buy at ${compactUsd(entry.usd)} cap`;
    case "drop_from_high":
      return `Buy ${entry.pct}% dip from ${durationText(entry.lookback_hours, true)} high`;
    case "rise_within":
      return `Buy ${entry.pct}% rise in ${durationText(entry.within_hours)}`;
    case "schedule":
      return `Buy every ${scheduleText(entry.every_hours)}`;
  }
}

function summarizeExit(exit: Exit, entry: Entry | null): string {
  switch (exit.type) {
    case "price": {
      const stop = exit.op === "<=" || (exit.op === "touch" && entry?.type === "price" && exit.usd < entry.usd);
      return `${stop ? "stop" : "sell"} at $${priceText(exit.usd)}`;
    }
    case "market_cap": {
      const stop = exit.op === "<=" || (exit.op === "touch" && entry?.type === "market_cap" && exit.usd < entry.usd);
      return `${stop ? "stop" : "sell"} at ${compactUsd(exit.usd)} cap`;
    }
    case "gain_pct":
      return `sell at ${gainText(exit.pct)}`;
    case "loss_pct":
      return `stop ${exit.pct}%`;
    case "trailing_pct":
      return `${exit.pct}% trailing stop`;
    case "after_hours":
      return `sell after ${durationText(exit.hours)}`;
  }
}

function summarizeStrategy(strategy: Strategy): string {
  const parts = [
    summarizeEntry(strategy.entry, strategy.period.type === "since_launch"),
    ...strategy.exits.map((x) => summarizeExit(x, strategy.entry)),
  ];
  return parts.join(", ");
}

function clipSummary(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  if (clean.length <= MAX_SUMMARY_CHARS) return clean;
  const cut = clean.slice(0, MAX_SUMMARY_CHARS - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > 40 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function summarizePlan(plan: Plan): string {
  if (plan.kind === "rule") return clipSummary(summarizeStrategy(plan.strategy));
  if (plan.kind === "copy") return `Copy of ${shortId(plan.copy.wallet)}`;
  const template = plan.script.template;
  if (template !== undefined) {
    const parts = [
      `Buy when ${signalPhrase(template.signal)}`,
      ...template.signal_exits.map((s) => `sell when ${signalPhrase(s)}`),
      ...template.exits.map((x) => summarizeExit(x, null)),
    ];
    return clipSummary(parts.join(", "));
  }
  return clipSummary(plan.script.summary[0] ?? plan.script.token);
}

export function shareMetaFromRun(run: ShareRun): ShareMeta {
  const m = run.metrics;
  const days = Math.max(1, Math.round((run.period.to - run.period.from) / 86_400_000));
  const netUsd = m.pnlUsd < 0 ? `\u2212${usdAmount(-m.pnlUsd)}` : `+${usdAmount(m.pnlUsd)}`;
  const costs = usdAmount(m.feesUsd + m.impactUsd);
  const summary = summarizePlan(run.plan);
  return {
    title: `${run.token.symbol} ${pct(m.pnlPct)} vs holding ${pct(m.holdPct)} · GeckoStrategy`,
    description: `${summary}. Net ${pct(m.pnlPct)} (${netUsd}) over ${days} day${days === 1 ? "" : "s"} vs holding ${pct(m.holdPct)}, after ${costs} in fees and impact.`,
  };
}

const TITLE_RE = /<title>[\s\S]*?<\/title>/i;
const DESC_RE = /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i;
const EXISTING_SOCIAL_RE = /\s*<meta\s+(?:property="og:(?:title|description)"|name="twitter:card")\s+content="[^"]*"\s*\/?>/gi;
const HEAD_CLOSE_RE = /[ \t]*<\/head>/i;

export function injectMetaTags(html: string, meta: ShareMeta): string {
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description);
  const titleTag = `<title>${title}</title>`;
  const descTag = `<meta name="description" content="${description}" />`;
  const socialTags = [
    `    <meta property="og:title" content="${title}" />`,
    `    <meta property="og:description" content="${description}" />`,
    `    <meta name="twitter:card" content="summary" />`,
  ].join("\n");

  let out = html.replace(EXISTING_SOCIAL_RE, "");
  out = TITLE_RE.test(out) ? out.replace(TITLE_RE, () => titleTag) : out;
  out = DESC_RE.test(out) ? out.replace(DESC_RE, () => descTag) : out;
  if (HEAD_CLOSE_RE.test(out)) {
    const missing = [
      ...(TITLE_RE.test(out) ? [] : [`    ${titleTag}`]),
      ...(DESC_RE.test(out) ? [] : [`    ${descTag}`]),
      socialTags,
    ].join("\n");
    out = out.replace(HEAD_CLOSE_RE, () => `${missing}\n  </head>`);
  }
  return out;
}

export function renderIndexHtml(html: string, runId: string | null, store: Pick<SavedStore, "get">): string {
  if (runId !== null && runId !== "") {
    const raw = store.get(runId);
    if (raw !== null) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw);
      } catch {
        decoded = undefined;
      }
      const parsed = ShareRunSchema.safeParse(decoded);
      if (parsed.success) return injectMetaTags(html, shareMetaFromRun(parsed.data));
    }
  }
  return injectMetaTags(html, DEFAULT_SHARE_META);
}
