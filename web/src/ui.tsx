import { Fragment, type ReactNode } from "react";
import type { FillTier } from "../../src/core/types";

/** Label and value rows that share one grid, so every value lines up down the column. */
export function Figures({ items }: { items: ReadonlyArray<{ label: string; value: ReactNode }> }) {
  return (
    <dl className="figures">
      {items.map((item) => (
        <Fragment key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** Colours a signed figure green or red. Zero and unsigned figures stay in ink. */
export function Delta({ value, children }: { value: number; children: ReactNode }) {
  return <span className={value > 0 ? "gain" : value < 0 ? "loss" : undefined}>{children}</span>;
}

/** The attribution CoinGecko's brand guide asks for, next to every set of their data. */
export function Credit() {
  return (
    <span className="credit">
      Data by{" "}
      <a href="https://www.coingecko.com/en/api?utm_source=geckostrategy&utm_medium=referral" target="_blank" rel="noreferrer">
        CoinGecko API
      </a>
    </span>
  );
}

export function SectionHead({ title, sub, computed, children }: { title: string; sub?: string; computed?: boolean; children?: ReactNode }) {
  return (
    <div className="section-head">
      <h2>{title}</h2>
      {sub !== undefined && <span className="sub">{sub}</span>}
      {children}
      {computed !== false && <span className="computed">GeckoStrategy computation</span>}
    </div>
  );
}

export function TierBadge({ tier }: { tier: FillTier }) {
  return <span className={`badge badge-${tier.toLowerCase()}`}>{tier}</span>;
}

export function State({ title, detail, action }: { title: string; detail?: string; action?: ReactNode }) {
  return (
    <div className="state" role="status">
      <h2>{title}</h2>
      {detail !== undefined && <p>{detail}</p>}
      {action}
    </div>
  );
}
