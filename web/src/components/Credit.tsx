/** The two attributions, placed beside the group of numbers they cover. */
export function Credit({ kind, className }: { kind: "data" | "computed"; className?: string }) {
  return <span className={className ? `credit ${className}` : "credit"}>{kind === "data" ? "Data by CoinGecko API" : "GeckoStrategy computation"}</span>;
}
