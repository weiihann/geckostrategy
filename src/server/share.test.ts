import { describe, expect, test } from "bun:test";
import { DEFAULT_SHARE_META, escapeHtml, injectMetaTags, renderIndexHtml, type ShareRun } from "./share";

const TEMPLATE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="description" content="Default description" />
    <title>Default title</title>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;

const DAY = 86_400_000;
const FROM = Date.UTC(2026, 8, 1);

function makeStore(runs: Record<string, string>) {
  return { get: (id: string) => runs[id] ?? null };
}

const RULE_RUN: ShareRun = {
  token: { symbol: "WIF" },
  plan: {
    kind: "rule",
    strategy: {
      token: "WIF",
      entry: { type: "price", op: "touch", usd: 0.12 },
      exits: [
        { type: "price", op: "touch", usd: 0.18, portion: 1 },
        { type: "price", op: "<=", usd: 0.1, portion: 1 },
      ],
      size: { amount: 1000, currency: "USD" },
      repeat: "once",
      period: { type: "last_days", days: 90 },
    },
  },
  period: { from: FROM, to: FROM + 90 * DAY },
  metrics: { pnlUsd: 112.4, pnlPct: 11.24, holdPct: -36.4, feesUsd: 4.5, impactUsd: 1.92 },
};

const SCRIPT_RUN: ShareRun = {
  token: { symbol: "JUP" },
  plan: {
    kind: "script",
    script: {
      token: "JUP",
      source: "export default function onBar() {}",
      summary: ["Buys after 3 red candles and exits on a 15% bounce."],
      assumptions: [],
      size: { amount: 1000, currency: "USD" },
      period: { type: "last_days", days: 30 },
    },
  },
  period: { from: FROM, to: FROM + 30 * DAY },
  metrics: { pnlUsd: -157, pnlPct: -15.7, holdPct: -36.2, feesUsd: 18.2, impactUsd: 3.1 },
};

describe("Open Graph and title injection", () => {
  test("injects title, og:title, og:description and twitter:card for a stored rule run", () => {
    const store = makeStore({ abc123: JSON.stringify(RULE_RUN) });
    const html = renderIndexHtml(TEMPLATE, "abc123", store);

    expect(html).toContain("<title>WIF +11.2% vs holding −36.4% · GeckoStrategy</title>");
    expect(html).toContain('<meta property="og:title" content="WIF +11.2% vs holding −36.4% · GeckoStrategy" />');
    expect(html).toContain(
      '<meta property="og:description" content="Buy at $0.12, sell at $0.18, stop at $0.10. Net +11.2% (+$112.40) over 90 days vs holding −36.4%, after $6.42 in fees and impact." />',
    );
    expect(html).toContain('<meta name="twitter:card" content="summary" />');
  });

  test("injects rule summary, return vs holding, and costs for a stored script run", () => {
    const store = makeStore({ scr1: JSON.stringify(SCRIPT_RUN) });
    const html = renderIndexHtml(TEMPLATE, "scr1", store);

    expect(html).toContain("<title>JUP −15.7% vs holding −36.2% · GeckoStrategy</title>");
    expect(html).toContain("Buys after 3 red candles and exits on a 15% bounce.");
    expect(html).toContain("Net −15.7% (−$157.00) over 30 days vs holding −36.2%, after $21.30 in fees and impact.");
    expect(html).toContain('<meta name="twitter:card" content="summary" />');
  });

  test("returns default tags for unknown ids, empty ids, and invalid stored JSON", () => {
    const store = makeStore({ broken: "{not json", partial: JSON.stringify({ token: {} }) });

    for (const id of [null, "", "missing-id", "broken", "partial"]) {
      const html = renderIndexHtml(TEMPLATE, id, store);
      expect(html).toContain(`<title>${escapeHtml(DEFAULT_SHARE_META.title)}</title>`);
      expect(html).toContain(`<meta property="og:title" content="${escapeHtml(DEFAULT_SHARE_META.title)}" />`);
      expect(html).toContain(`<meta property="og:description" content="${escapeHtml(DEFAULT_SHARE_META.description)}" />`);
      expect(html).toContain('<meta name="twitter:card" content="summary" />');
    }
  });

  test("escapes HTML special characters and ignores replacement patterns like $&", () => {
    const hostile: ShareRun = {
      ...SCRIPT_RUN,
      token: { symbol: 'WIF</title><script>alert("x")</script>' },
      plan: {
        kind: "script",
        script: {
          ...SCRIPT_RUN.plan.kind === "script" ? SCRIPT_RUN.plan.script : { token: "WIF", source: "x", summary: ["x"], assumptions: [], size: { amount: 1000, currency: "USD" }, period: { type: "last_days", days: 30 } },
          summary: [`Buy "$&" & 'hold' <img src=x onerror=alert(1)>`],
        },
      },
    };
    const store = makeStore({ xss: JSON.stringify(hostile) });
    const html = renderIndexHtml(TEMPLATE, "xss", store);

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).toContain("WIF&lt;/title&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("Buy &quot;$&amp;&quot; &amp; &#39;hold&#39; &lt;img src=x onerror=alert(1)&gt;");
    // Ensure $& did not expand into the matched <title> or <meta> tag.
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/property="og:description"/g)).toHaveLength(1);
  });

  test("re-injecting tags does not duplicate social meta tags", () => {
    const once = injectMetaTags(TEMPLATE, DEFAULT_SHARE_META);
    const twice = injectMetaTags(once, { title: "Updated", description: "New desc" });
    expect(twice.match(/property="og:title"/g)).toHaveLength(1);
    expect(twice.match(/property="og:description"/g)).toHaveLength(1);
    expect(twice.match(/name="twitter:card"/g)).toHaveLength(1);
    expect(twice).toContain("<title>Updated</title>");
    expect(twice).toContain('content="New desc"');
  });
});
