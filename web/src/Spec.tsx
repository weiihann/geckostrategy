import type { ReactNode } from "react";
import type { Spec } from "../../src/core/types";
import { usdAmount } from "./format";

function Code({ children }: { children: string }) {
  return <code>{children}</code>;
}

/** The spec as plain English: window, entry, exits, sizing. */
export function SpecText({ spec }: { spec: Spec }) {
  const { universe, entry, exits, sizing } = spec;
  const tiers = (exits.take_profit ?? []).map((tier) => `${tier.size_pct}% of the position at +${tier.profit_pct}%`).join(" and ");
  const sentences: ReactNode[] = [
    <>
      Pools on {universe.dex.join(", ")} created from {universe.created_after} to {universe.created_before}. Enter when{" "}
      <Code>{entry.expr}</Code> on {entry.bar} bars, once a pool has traded {entry.min_age_bars} bars. The fill comes{" "}
      {entry.latency_bars} bar{entry.latency_bars === 1 ? "" : "s"} later.
    </>,
  ];
  if (universe.eligibility !== undefined) {
    sentences.push(
      <>
        A pool can only be entered while <Code>{universe.eligibility}</Code>.
      </>,
    );
  }
  sentences.push(
    <>
      {tiers !== "" && <>Take profit on {tiers}. </>}Stop at −{exits.stop_pct}%
      {exits.trailing_stop_pct !== undefined && <>, trail the high by {exits.trailing_stop_pct}%</>}, and close after{" "}
      {exits.time_stop_bars} bars whatever the price.
    </>,
    <>
      {usdAmount(sizing.size_usd)} per entry, at most {sizing.max_open} positions open at once.
    </>,
  );
  return (
    <p className="spec-text">
      {sentences.map((sentence, i) => (
        <span key={i}>{sentence} </span>
      ))}
    </p>
  );
}
