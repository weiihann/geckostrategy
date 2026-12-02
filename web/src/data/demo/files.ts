// Written by scripts/demo-data.ts after every run. Do not edit: rerun the script.
/** One lazy loader per candle file in ./data, so a run loads only the token it needs. */
export const candleFiles: Readonly<Record<string, () => Promise<unknown>>> = {
  bome: () => import("./data/bome.json"),
  bonk: () => import("./data/bonk.json"),
  jup: () => import("./data/jup.json"),
  popcat: () => import("./data/popcat.json"),
  pump: () => import("./data/pump.json"),
  sol: () => import("./data/sol.json"),
  tslax: () => import("./data/tslax.json"),
  wif: () => import("./data/wif.json"),
  xten: () => import("./data/xten.json"),
};
