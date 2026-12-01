import { useEffect, useState, type MouseEvent, type ReactNode } from "react";

export type Page = "results" | "replay";

export interface Route {
  page: Page;
  runId: string | null;
}

function readRoute(): Route {
  const url = new URL(window.location.href);
  return {
    page: url.pathname.replace(/\/+$/, "") === "/replay" ? "replay" : "results",
    runId: url.searchParams.get("run"),
  };
}

export function hrefFor(page: Page, runId: string | null): string {
  return `${page === "replay" ? "/replay" : "/"}${runId === null ? "" : `?run=${encodeURIComponent(runId)}`}`;
}

export function navigate(href: string, options?: { replace?: boolean }): void {
  if (options?.replace === true) window.history.replaceState(null, "", href);
  else window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const update = () => setRoute(readRoute());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  return route;
}

/** An anchor that swaps the page in place; modifier clicks keep the browser's default. */
export function Link({
  href,
  children,
  className,
  active,
}: {
  href: string;
  children: ReactNode;
  className?: string;
  active?: boolean;
}) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      navigate(href);
    }
  };
  return (
    <a href={href} onClick={onClick} className={className} aria-current={active === true ? "page" : undefined}>
      {children}
    </a>
  );
}
