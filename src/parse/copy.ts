/**
 * "Copy <wallet address>" in the idea box opens Copy a wallet with that address. A Solana address is base58, 32 to 44
 * characters, and never holds 0, O, I or l. The only words allowed are "copy" and the address, so an idea that merely
 * mentions copying, such as "copy the top trader", still reads as a rule and not as this.
 */
const COPY = /^\s*copy\s+([1-9A-HJ-NP-Za-km-z]{32,44})\s*\.?\s*$/i;

/** True for a string shaped like a Solana wallet address. */
export const isWalletAddress = (text: string): boolean => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text);

/** The wallet a "Copy <address>" idea names, or null when the idea is not one. */
export function parseCopy(text: string): string | null {
  const match = COPY.exec(text);
  return match === null ? null : match[1]!;
}
