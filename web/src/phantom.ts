// Phantom's injected provider, as documented at docs.phantom.app. No adapter library: the app calls
// connect and disconnect and reads publicKey, nothing else.
export interface PublicKeyLike {
  toString(): string;
}

export interface PhantomProvider {
  readonly publicKey: PublicKeyLike | null;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: PublicKeyLike }>;
  disconnect(): Promise<void>;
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
  return "connect" in value && typeof value.connect === "function" && "disconnect" in value && typeof value.disconnect === "function";
}

/** Null when Phantom is not installed in this browser. */
export function getPhantom(): PhantomProvider | null {
  const injected: unknown = window.phantom?.solana;
  return isPhantomProvider(injected) ? injected : null;
}

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Asks Phantom for an account and returns its address. The promise rejects when the reader dismisses the prompt. */
export async function connectPhantom(provider: PhantomProvider): Promise<string | null> {
  const { publicKey } = await provider.connect();
  const address = isPublicKeyLike(publicKey) ? publicKey.toString() : "";
  if (!BASE58_ADDRESS.test(address)) throw new Error("Phantom returned an address GeckoStrategy could not read.");
  return address;
}
