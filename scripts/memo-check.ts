// Proves the Solana memo path with the payer from SOLANA_PAYER_SECRET_KEY. Zero CoinGecko credits.
// Commits one memo (about 5,000 lamports on mainnet), verifies it, and checks that a wrong hash is refused.
// Usage: bun run scripts/memo-check.ts
import { commitMemo, readSolanaConfig, verifyMemo } from "../src/server/solana";

const config = await readSolanaConfig(process.env);
if (config.payer === null) {
  console.error("Set SOLANA_PAYER_SECRET_KEY to a funded wallet, or SOLANA_NETWORK=devnet with a funded devnet wallet.");
  process.exit(2);
}
console.log(`network ${config.network}, payer ${config.payer.publicKey.toBase58()}`);
const specHash = `check-${Date.now().toString(16)}`;
const signature = await commitMemo(config, specHash);
console.log(`memo sent: ${signature}`);
await config.connection.confirmTransaction(signature, "confirmed");

// Indexing can lag confirmation by a moment, so look a few times before giving up.
let verdict = await verifyMemo(config, signature, specHash);
for (let i = 0; i < 10 && !verdict.ok; i++) {
  await Bun.sleep(2000);
  verdict = await verifyMemo(config, signature, specHash);
}
console.log(`verify: ${JSON.stringify(verdict)}`);
const wrong = await verifyMemo(config, signature, "another-hash");
console.log(`wrong hash refused: ${JSON.stringify(wrong)}`);
if (!verdict.ok || verdict.signer !== config.payer.publicKey.toBase58() || wrong.ok) {
  console.error("FAIL");
  process.exit(1);
}
console.log("PASS");
