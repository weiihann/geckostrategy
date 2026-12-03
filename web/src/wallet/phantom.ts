// Phantom's older injected provider, as documented at docs.phantom.app. Phantom registers itself with the Wallet
// Standard too (standard.ts), and that is what the app reads first; this is the fallback for a Phantom that only
// injected this provider, at window.phantom.solana. No adapter library: the app connects, reads the public key, and
// signs Jupiter's sign-in message and its deposit and withdrawal transactions.
import type { VersionedTransaction } from "@solana/web3.js";

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface PublicKeyLike {
  toString(): string;
}

export interface PhantomProvider {
  readonly publicKey: PublicKeyLike | null;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: PublicKeyLike }>;
  disconnect(): Promise<void>;
  signMessage(message: Uint8Array): Promise<{ readonly signature: Uint8Array }>;
  /** Phantom answers the transaction signed, as its own copy of the class. */
  signTransaction(transaction: VersionedTransaction): Promise<{ serialize(): Uint8Array }>;
  /** Phantom's own events: `accountChanged` with the new public key, and `disconnect`. */
  on?(event: string, listener: (argument: unknown) => void): void;
}

declare global {
  interface Window {
    phantom?: { solana?: unknown };
  }
}
function isPublicKeyLike(value: unknown): value is PublicKeyLike {
  return typeof value === "object" && value !== null && "toString" in value && typeof value.toString === "function";
}

function isPhantomProvider(value: unknown): value is PhantomProvider {
  if (typeof value !== "object" || value === null) return false;
  if (!("isPhantom" in value) || value.isPhantom !== true) return false;
  if (!("publicKey" in value) || !(value.publicKey === null || isPublicKeyLike(value.publicKey))) return false;
  const has = (name: string) => name in value && typeof Reflect.get(value, name) === "function";
  return has("connect") && has("disconnect") && has("signMessage") && has("signTransaction");
}

/** Null when Phantom did not inject its provider. */
export function injectedPhantom(injected: unknown): PhantomProvider | null {
  return isPhantomProvider(injected) ? injected : null;
}

/** The address a public key stands for, when it reads as a Solana one. Null otherwise. */
export function publicKeyText(value: unknown): string | null {
  const text = isPublicKeyLike(value) ? value.toString() : typeof value === "string" ? value : null;
  return text !== null && BASE58_ADDRESS.test(text) ? text : null;
}
