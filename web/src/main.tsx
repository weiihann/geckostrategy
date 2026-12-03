import { Component, StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { DataSource } from "./data/source";
import { createLiveSource, openEventSource } from "./data/live";
import { App } from "./App";
import "./styles.css";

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

function DemoMount() {
  const [source, setSource] = useState<DataSource | null>(null);
  useEffect(() => {
    let alive = true;
    void import("./data/demo").then((m) => {
      if (alive) setSource(m.demoSource);
    });
    return () => {
      alive = false;
    };
  }, []);
  if (source === null) return null;
  return <App source={source} restored={null} initialSearch={location.search} />;
}

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  // When a dependency outside any refresh boundary changes in dev (the engine, the demo bundle), Vite re-runs this
  // module; unmounting first keeps one root on the container instead of stacking a second.
  import.meta.hot?.dispose(() => root.unmount());
  if (import.meta.env.VITE_DATA_SOURCE === "demo") {
    root.render(<StrictMode><ErrorBoundary><DemoMount /></ErrorBoundary></StrictMode>);
  } else {
    const source = createLiveSource({ fetch: (url, init) => fetch(url, init), openStream: openEventSource });
    root.render(
      <StrictMode>
        <ErrorBoundary>
          <App source={source} restored={null} initialSearch={location.search} />
        </ErrorBoundary>
      </StrictMode>,
    );
  }
}
