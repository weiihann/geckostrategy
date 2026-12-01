import { useEffect } from "react";
import type { Run } from "../../src/core/types";
import { listRuns } from "./api";
import { utc } from "./format";
import { Gecko } from "./Gecko";
import { ReplayPage } from "./ReplayPage";
import { ResultsPage } from "./ResultsPage";
import { Link, hrefFor, navigate, useRoute, type Route } from "./route";
import { State } from "./ui";
import { useResource, type Resource } from "./useResource";

function Topbar({ route }: { route: Route }) {
  return (
    <header className="topbar">
      <Link href={hrefFor("results", route.runId)} className="brand">
        <Gecko />
        GeckoStrategy
      </Link>
      <nav className="nav" aria-label="Pages">
        <Link href={hrefFor("results", route.runId)} active={route.page === "results"}>
          Results
        </Link>
        <Link href={hrefFor("replay", route.runId)} active={route.page === "replay"}>
          Replay
        </Link>
      </nav>
    </header>
  );
}

function Sidebar({ runs, route }: { runs: Resource<Run[]>; route: Route }) {
  return (
    <aside className="sidebar">
      <h2>Recent runs</h2>
      {runs.status === "loading" && <p className="note">Loading…</p>}
      {runs.status === "error" && <p className="notice">{runs.error.message}</p>}
      {runs.status === "ready" && runs.data.length === 0 && <p className="note">No runs yet.</p>}
      {runs.status === "ready" && runs.data.length > 0 && (
        <ul className="runs">
          {runs.data.map((run) => (
            <li key={run.id}>
              <Link href={hrefFor(route.page, run.id)} active={run.id === route.runId}>
                <span className="run-name">{run.spec.name}</span>
                <span className="run-meta">
                  {utc(run.created_at)}
                  {run.status === "running" ? " · Running" : run.status === "error" ? " · Failed" : ""}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

export function App() {
  const route = useRoute();
  const runs = useResource(listRuns, [route.page]);

  // Without a run in the URL, open the most recent one.
  useEffect(() => {
    if (route.runId !== null || runs.status !== "ready") return;
    const first = runs.data[0];
    if (first !== undefined) navigate(hrefFor(route.page, first.id), { replace: true });
  }, [route, runs]);

  let content;
  if (route.runId === null) {
    if (runs.status === "error") {
      content = (
        <State
          title="Runs could not be loaded"
          detail={runs.error.message}
          action={
            <button className="btn" onClick={runs.retry}>
              Try again
            </button>
          }
        />
      );
    } else if (runs.status === "ready" && runs.data.length === 0) {
      content = <State title="No backtests yet" detail="Ask your agent to run a spec. Each run appears here with its verdict." />;
    } else {
      content = <State title="Loading" />;
    }
  } else {
    content = route.page === "replay" ? <ReplayPage runId={route.runId} /> : <ResultsPage runId={route.runId} />;
  }

  return (
    <div className="app">
      <Topbar route={route} />
      <div className="shell">
        <Sidebar runs={runs} route={route} />
        <main className="content">{content}</main>
      </div>
    </div>
  );
}
