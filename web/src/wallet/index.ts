/**
 * The app's one wallet state. The header's button and the Jupiter drawer both read this store, so connecting from
 * either updates both. The browser's wallets are read once, here, and the wallet connected last time is connected
 * again silently: that works where the site is trusted, and elsewhere leaves the button at "Connect wallet".
 */
import { useMemo, useSyncExternalStore } from "react";
import type { VersionedTransaction } from "@solana/web3.js";
import type { Signer } from "../jupiter/live";
import { pageSource, type WalletAccount, type WalletSource } from "./standard";
import { createWalletStore, type WalletState, type WalletStore } from "./state";

/** Phantom's injected provider, where it has always been. */
const phantom = (): unknown => (typeof window === "undefined" ? null : (window.phantom?.solana ?? null));
/** The browser's storage for the wallet connected last time. Null when the browser refuses storage altogether. */
function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
const nowhere: WalletSource = { wallets: [], watch: () => () => {}, remembered: () => null, remember: () => {} };

const source = typeof window === "undefined" ? nowhere : pageSource(window, phantom, storage());
export const walletStore: WalletStore = createWalletStore(source);

const last = source.remembered();
if (last !== null && source.wallets.some((w) => w.name === last)) void walletStore.connect(last, { silent: true });

/** The connected account as the Jupiter flow signs with it: Jupiter's challenge message, and the deposit's bytes. */
export function signerOf(account: WalletAccount): Signer {
  return {
    signMessage: async (message) => ({ signature: await account.signMessage(message) }),
    // web3.js loads only when a transaction is signed, so opening the page never downloads it.
    signTransaction: async (transaction: VersionedTransaction): Promise<{ serialize(): Uint8Array }> => {
      const { VersionedTransaction } = await import("@solana/web3.js");
      return VersionedTransaction.deserialize(await account.signTransaction(transaction.serialize()));
    },
  };
}

/** What the header's button and the drawer read. `connect` names the wallet, or connects the only one there is. */
export type Wallet = WalletState & {
  connect(name?: string): Promise<void>;
  disconnect(): Promise<void>;
};

const { connect, disconnect } = walletStore;

export function useWallet(): Wallet {
  const state = useSyncExternalStore(walletStore.subscribe, walletStore.getState, walletStore.getState);
  return useMemo(() => ({ ...state, connect, disconnect }), [state]);
}
