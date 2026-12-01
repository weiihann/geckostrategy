import { useCallback, useEffect, useRef, useState } from "react";

export type Resource<T> =
  | { status: "loading"; retry: () => void }
  | { status: "error"; error: Error; retry: () => void }
  | { status: "ready"; data: T; retry: () => void };

type State<T> = { status: "loading" } | { status: "error"; error: Error } | { status: "ready"; data: T };

function sameDeps(a: ReadonlyArray<unknown> | null, b: ReadonlyArray<unknown>): boolean {
  return a !== null && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
}

/**
 * Runs `load` whenever `deps` change and shows a loading state. `retry` reloads with the same deps and
 * keeps the current state on screen until the answer arrives, so polling never flickers.
 */
export function useResource<T>(load: () => Promise<T>, deps: ReadonlyArray<unknown>): Resource<T> {
  const [state, setState] = useState<State<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const previousDeps = useRef<ReadonlyArray<unknown> | null>(null);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    const silent = sameDeps(previousDeps.current, deps);
    previousDeps.current = deps;
    if (!silent) setState({ status: "loading" });
    let active = true;
    load().then(
      (data) => {
        if (active) setState({ status: "ready", data });
      },
      (error: unknown) => {
        if (active) setState({ status: "error", error: error instanceof Error ? error : new Error(String(error)) });
      },
    );
    return () => {
      active = false;
    };
    // `load` closes over `deps`; listing them is what re-runs it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, attempt]);

  return { ...state, retry };
}
