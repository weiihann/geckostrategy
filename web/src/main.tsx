import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { DataSource } from "./data/source";
import { createLiveSource, openEventSource } from "./data/live";
import { App } from "./App";
import { ShareView } from "./components/ShareView";
import { readLabUrl } from "./labUrl";
import type { Restored } from "./useLab";
import "./styles.css";

/** Keeps a render error on one readable card instead of a blank page. */
class ErrorBoundary extends Component<{ readonly children: ReactNode }, { readonly error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="app">
          <main className="page">
            <section className="card" role="alert">
              <h2 className="eyebrow">Something went wrong</h2>
              <p className="tweakerr">{this.state.error.message}</p>
              <button type="button" className="btn" onClick={() => location.reload()}>Reload</button>
            </section>
          </main>
        </div>
      );
    }
    return this.props.children;
  }
}

/** "demo" runs the bundled engine in the browser; anything else talks to the server. The demo bundle loads only when chosen. */
async function pickSource(): Promise<DataSource> {
  if (import.meta.env.VITE_DATA_SOURCE === "demo") return (await import("./data/demo")).demoSource;
  return createLiveSource({ fetch: (url) => fetch(url), openStream: openEventSource });
}

/** The lab reopens on `/?run=…&say=…` when the run is still stored; an unknown run opens a fresh lab at /. */
async function restore(source: DataSource): Promise<Restored | null> {
  const link = readLabUrl(location.search);
  if (!link) return null;
  const result = await source.getRun(link.runId).catch(() => null);
  if (result) return { text: link.sentence, result };
  history.replaceState(null, "", "/");
  return null;
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  // When a dependency outside any refresh boundary changes in dev (the engine, the demo bundle), Vite re-runs this
  // module; unmounting first keeps one root on the container instead of stacking a second.
  import.meta.hot?.dispose(() => root.unmount());
  const shared = /^\/r\/([^/]+)\/?$/.exec(location.pathname);
  void pickSource().then(async (source) => {
    if (shared) {
      const id = decodeURIComponent(shared[1] ?? "");
      root.render(<StrictMode><ErrorBoundary><ShareView source={source} id={id} onHome={() => location.assign("/")} /></ErrorBoundary></StrictMode>);
      return;
    }
    const restored = await restore(source);
    root.render(<StrictMode><ErrorBoundary><App source={source} restored={restored} /></ErrorBoundary></StrictMode>);
  });
}
