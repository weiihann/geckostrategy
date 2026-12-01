/**
 * Reads configuration from the environment. This is the only module that looks at
 * COINGECKO_API_KEY. Browser code must never import it.
 */
export function readApiKey(env: Record<string, string | undefined>): string {
  const key = env.COINGECKO_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "COINGECKO_API_KEY is not set. Paste the key into .env at the repo root. See env.example.",
    );
  }
  return key;
}
