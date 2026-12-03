import type { EndpointUsage } from "../../../src/core/result";
import { dateTick } from "../chart";
import { int } from "../text";

function rangeText(p: EndpointUsage): string | null {
  if (p.from === undefined || p.to === undefined) return null;
  return `${dateTick(p.from)} to ${dateTick(p.to)}`;
}

export function DataUsed({ provenance }: { readonly provenance: readonly EndpointUsage[] }) {
  if (provenance.length === 0) return null;
  const totalCalls = provenance.reduce((s, p) => s + p.calls, 0);
  const bundled = provenance.every((p) => p.bundled);
  return (
    <details className="rnotes rdata">
      <summary>Data used · {bundled ? "bundled" : `${int(totalCalls)} call${totalCalls === 1 ? "" : "s"}`}</summary>
      <div className="pdata">
        <ul className="plist">
          {provenance.map((p) => {
            const span = rangeText(p);
            return (
              <li key={p.endpoint} className="prow">
                <code className="pep">{p.endpoint}</code>
                <span className="pmeta">
                  {p.bundled
                    ? "Bundled at build time"
                    : `${int(p.calls)} call${p.calls === 1 ? "" : "s"} · ${int(p.cached)} cached · ${int(p.credits)} credit${p.credits === 1 ? "" : "s"}`}
                  {span !== null && ` · ${span}`}
                </span>
              </li>
            );
          })}
        </ul>
        <p className="pattr">Market data by CoinGecko API.</p>
      </div>
    </details>
  );
}
