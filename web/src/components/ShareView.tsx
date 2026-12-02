/** /r/<id>: a run someone shared, loaded from the source and never rerun. */
import { ArrowLeft } from "lucide-react";
import type { DataSource } from "../data/source";
import type { RunResult } from "../../../src/core/result";
import { cardLines } from "../../../src/parse";
import { useResource } from "../useResource";
import { Header } from "../App";
import { ResultView } from "./ResultView";

interface Props {
  readonly source: DataSource;
  readonly id: string;
  readonly onHome: () => void;
}

export function ShareView({ source, id, onHome }: Props) {
  const run = useResource((): Promise<RunResult | null> => source.getRun(id), [id, source]);
  return (
    <div className="app" data-phase="share">
      <Header kind={source.kind} />
      <main className="page share">
        <div className="share-bar">
          <button type="button" className="btn" onClick={onHome}><ArrowLeft size={14} />Try your own idea</button>
          {run.status === "ready" && run.data !== null && <span className="fine">A shared run, shown as it was computed. Nothing reruns.</span>}
        </div>
        {run.status === "loading" && (
          <section className="stage"><div className="stage-body"><div className="stage-message"><b>Loading the shared run</b><span>Looking it up</span></div></div></section>
        )}
        {run.status === "error" && (
          <section className="card"><h2 className="eyebrow">Couldn't load the link</h2><p className="tweakerr">{run.error.message}</p><button type="button" className="btn" onClick={run.retry}>Try again</button></section>
        )}
        {run.status === "ready" && run.data === null && (
          <section className="card missing">
            <h2 className="eyebrow">No run at this link</h2>
            <p>{source.kind === "demo" ? "The demo keeps runs in the browser that made them, so a link opens only there. Type the idea again to rerun it here." : "The server has no run with this id. The link may be mistyped."}</p>
          </section>
        )}
        {run.status === "ready" && run.data !== null && (
          <div className="lab">
            <div className="left">
              <section className="card" aria-label="The rule">
                <h2 className="eyebrow">The rule · {run.data.token.symbol}</h2>
                <ol className="rules">
                  {cardLines(run.data.strategy, run.data.defaulted).filter((l) => l.role !== "token").map((l, i) => (
                    <li key={i} className="rule"><span className="rtext">{l.parts.map((p) => p.text).join("")}</span></li>
                  ))}
                </ol>
              </section>
            </div>
            <div className="right"><ResultView result={run.data} playKey={`share-${id}`} /></div>
          </div>
        )}
      </main>
    </div>
  );
}
