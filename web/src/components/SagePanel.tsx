import { Code2 } from "lucide-react";
import { SAGE_FEATURED_IDS, SAGE_IDEAS, type SageIdea } from "../../../src/script/sage";
import { ConnectAgent } from "./ConnectAgent";

export type SageStage =
  | { readonly kind: "idle" }
  | { readonly kind: "thinking"; readonly idea: SageIdea; readonly prompt: string }
  | { readonly kind: "writing"; readonly idea: SageIdea; readonly prompt: string; readonly shownChars: number }
  | { readonly kind: "nomatch"; readonly prompt: string };

const FEATURED: readonly SageIdea[] = SAGE_FEATURED_IDS.map((id) => SAGE_IDEAS.find((i) => i.id === id)).filter(
  (i): i is SageIdea => i !== undefined,
);

export function SageDisclosure({ onPick }: { readonly onPick: (idea: SageIdea) => void }) {
  return (
    <div className="sage-foot">
      <div className="sage-honesty">
        <span className="sage-demo-tag">Demo</span>
        <span>Sage replays programs prepared in advance. Connect your AI agent to write any idea.</span>
      </div>
      <div className="sage-chips" role="list" aria-label="Sage showcase ideas">
        {FEATURED.map((idea) => (
          <button
            key={idea.id}
            type="button"
            className="sage-chip"
            onClick={() => onPick(idea)}
          >
            {idea.prompt}
          </button>
        ))}
      </div>
      <ConnectAgent />
    </div>
  );
}

export function SageNoMatch({ onPick }: { readonly onPick: (idea: SageIdea) => void }) {
  return (
    <div className="sage-nomatch" role="status">
      <div className="sage-nomatch-head">
        <span>Sage has no prepared program for that idea yet. Try a showcase prompt or connect your AI agent.</span>
        <ConnectAgent label="Connect your AI agent" inline />
      </div>
      <div className="sage-chips">
        {FEATURED.map((idea) => (
          <button key={idea.id} type="button" className="sage-chip" onClick={() => onPick(idea)}>
            {idea.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function SageStreamCard({ stage }: { readonly stage: Extract<SageStage, { kind: "thinking" | "writing" }> }) {
  const isThinking = stage.kind === "thinking";
  const text = isThinking ? "" : stage.idea.script.source.slice(0, stage.shownChars);
  return (
    <section className="sage-stream" aria-live="polite">
      <div className="sage-stream-head">
        <span className="sage-stream-title">
          <Code2 size={15} aria-hidden="true" />
          <b>{isThinking ? "Sage is reading your idea..." : `Sage is writing ${stage.idea.script.token} strategy`}</b>
        </span>
        <span className="sage-demo-tag">Demo replay</span>
      </div>
      {isThinking ? (
        <div className="sage-thinking-bar">
          <span className="sage-pulse" />
          <span>Selecting toolkit indicators and order rules for {stage.idea.script.token}</span>
        </div>
      ) : (
        <pre className="sage-code">
          <code>{text}<span className="sage-caret" aria-hidden="true" /></code>
        </pre>
      )}
    </section>
  );
}
