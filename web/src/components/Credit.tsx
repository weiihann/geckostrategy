/** CoinGecko's attribution. It sits once by the chart and once in the footer. */
export function Credit({ className }: { className?: string }) {
  return (
    <a className={className ? `credit ${className}` : "credit"} href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">
      Data by CoinGecko API
    </a>
  );
}
