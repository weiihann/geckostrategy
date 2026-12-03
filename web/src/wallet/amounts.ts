/** Units of a token in whole tokens: 10000000 of a six-decimal token reads "10", and 3500000 reads "3.5". */
export function tokenAmount(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, "0");
  const whole = decimals === 0 ? digits : digits.slice(0, -decimals);
  const fraction = decimals === 0 ? "" : digits.slice(-decimals).replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""}`;
}

export const solText = (lamports: bigint): string => `${tokenAmount(lamports, 9)} SOL`;
export const usdcText = (units: bigint): string => `${tokenAmount(units, 6)} USDC`;
