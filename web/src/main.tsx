import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { demoSource } from "./data/demo";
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

/** The lab reopens on `/?run=…&say=…` when the run is still stored; an unknown run opens a fresh lab at /. */
async function restore(): Promise<Restored | null> {
  const link = readLabUrl(location.search);
  if (!link) return null;
  const result = await demoSource.getRun(link.runId).catch(() => null);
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
  if (shared) {
    const id = decodeURIComponent(shared[1] ?? "");
    root.render(<StrictMode><ErrorBoundary><ShareView source={demoSource} id={id} onHome={() => location.assign("/")} /></ErrorBoundary></StrictMode>);
  } else {
    void restore().then((restored) => {
      root.render(<StrictMode><ErrorBoundary><App source={demoSource} restored={restored} /></ErrorBoundary></StrictMode>);
    });
  }
}
