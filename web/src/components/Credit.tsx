/** CoinGecko's attribution guide asks for its official logo, unaltered, linked to the API page. */
export function Credit({ onDark = false }: { onDark?: boolean }) {
  return (
    <a className={onDark ? "credit on-dark" : "credit"} href="https://www.coingecko.com/en/api?utm_source=geckostrategy&utm_medium=referral" target="_blank" rel="noreferrer">
      Data powered by
      <img src={onDark ? "/coingecko-api-on-dark.svg" : "/coingecko-api-on-light.svg"} alt="CoinGecko API" width={99} height={18} />
    </a>
  );
}
