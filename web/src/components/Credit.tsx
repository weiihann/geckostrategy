/** CoinGecko's attribution guide asks for its official logo, unaltered, linked to the API page. */
export function Credit({ onDark = false }: { onDark?: boolean }) {
  return (
    <a className={onDark ? "credit on-dark" : "credit"} href="https://www.coingecko.com/en/api?utm_source=geckostrategy&utm_medium=referral" target="_blank" rel="noreferrer">
      Data powered by
      <img className="cg-light" src="/coingecko-api-on-light.svg" alt="CoinGecko API" width={99} height={18} />
      <img className="cg-dark" src="/coingecko-api-on-dark.svg" alt="CoinGecko API" width={99} height={18} />
    </a>
  );
}
