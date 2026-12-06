import { ChevronRight } from "lucide-react";
import type { PoolInfo, RunResult, TokenCandidate } from "../../../src/core/result";
import type { Defaulted, Script } from "../../../src/core/strategy";
import { authorOf } from "../../../src/script/author";
import { periodChoices } from "../describe";
import { untitled } from "../editor/draft";
import type { Resource } from "../useResource";
import type { ShownScript } from "../useLab";
import { AUTHORS, AuthorBadge } from "./Authorship";
import { CodeView } from "./CodeView";
import { PeriodValue, SizeValue } from "./RunSettings";
import { Tag } from "./StrategyCard";
import { TokenBlock } from "./TokenBlock";

interface Props {
  readonly shown: ShownScript;
  /** What the run showing this program recorded about where it came from. */
  readonly arrivedVia: RunResult["arrivedVia"];
  readonly candidates: Resource<readonly TokenCandidate[]>;
  readonly pool: string | null;
  readonly pickerOpen: boolean;
  readonly examples: readonly string[];
  readonly kind: "demo" | "live";
  readonly compact: boolean;
  readonly tested: boolean;
  readonly now: Date;
  /** The pool the run on screen priced, whose fee the token card shows while that pool is the one selected. */
  readonly priced?: PoolInfo | null | undefined;
  readonly onPool: (address: string) => void;
  readonly onPicker: (open: boolean) => void;
  /** The same program with a new token, size or period. `cleared` is the default the trader just replaced. */
  readonly onChange: (script: Script, cleared: Defaulted | null) => void;
  /** Opens this program in the code editor. Null while it runs, so the run in flight is what the card shows. */
  readonly onEdit: (() => void) | null;
}

export function ScriptCard({ shown, arrivedVia, candidates, pool, pickerOpen, examples, kind, compact, tested, now, priced, onPool, onPicker, onChange, onEdit }: Props) {
  const { script, defaulted } = shown;
  const author = authorOf(script, arrivedVia);
  // A program the trader wrote has no lines read off a sentence. Its description is their own note beside the code,
  // and no note at all when it only names the run.
  const own = author === "trader";
  const noted = script.summary.length > 1 || script.summary[0] !== untitled(script.token);
  return (
    <section className={compact ? "card script-card compact" : "card script-card"} aria-label="The script I'll test">
      <h2 className="eyebrow">{tested ? "What I tested" : "What I'll test"}</h2>
      <AuthorBadge author={author} />
      <TokenBlock
        token={script.token}
        candidates={candidates}
        pool={pool}
        pickerOpen={pickerOpen}
        locked={false}
        examples={examples}
        kind={kind}
        now={now}
        priced={priced}
        onPool={onPool}
        onPicker={onPicker}
        onSwap={(sym) => onChange({ ...script, token: sym }, null)}
      />
      {!own && (
        <ol className="rules">
          {script.summary.map((line, i) => (
            <li key={i} className="rule meta">
              <span className="glyph meta" aria-hidden="true"><ChevronRight size={13} strokeWidth={2.6} /></span>
              <div className="rtext">{line}</div>
            </li>
          ))}
        </ol>
      )}
      <div className="card-meta">
        <span className="def">Spends <SizeValue size={script.size} onChange={(size) => onChange({ ...script, size }, "size")} /> on each buy{defaulted.includes("size") && <Tag />}</span>
        <span className="def">Over the <PeriodValue period={script.period} choices={periodChoices(script.timeframe ?? "hour", script.period)} onChange={(period) => onChange({ ...script, period }, "period")} />{defaulted.includes("period") && <Tag />}</span>
        <span className="def">{script.timeframe === "minute" ? "Minute" : "Hourly"}</span>
      </div>
      {own ? (
        noted && (
          <div className="assumed note">
            <div className="assumed-h">Your note</div>
            {script.summary.map((line, i) => (<p key={i}>{line}</p>))}
          </div>
        )
      ) : (
        script.assumptions.length > 0 && (
          <div className="assumed">
            <div className="assumed-h">{AUTHORS[author].choices}</div>
            <ul>{script.assumptions.map((a, i) => (<li key={i}>{a}</li>))}</ul>
          </div>
        )
      )}
      <CodeView key={script.source} source={script.source} open={own} onEdit={onEdit} />
    </section>
  );
}
