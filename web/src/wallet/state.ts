import type { WalletAccount, WalletOption, WalletSource } from "./standard";

/**
 * The app's one wallet state, as a discriminated union. `connecting` and `connected` carry the wallets there are, so
 * a wallet that registers while another connects is not lost; `attempt` tells a connection that was superseded from
 * the one in flight.
 */
export type WalletState =
  | { readonly status: "no_wallet" }
  | { readonly status: "available"; readonly wallets: readonly WalletOption[] }
  | { readonly status: "connecting"; readonly wallets: readonly WalletOption[]; readonly name: string; readonly attempt: number; readonly silent: boolean }
  | { readonly status: "connected"; readonly wallets: readonly WalletOption[]; readonly wallet: WalletOption; readonly account: WalletAccount }
  | { readonly status: "error"; readonly wallets: readonly WalletOption[]; readonly message: string };

export type WalletAction =
  | { readonly type: "wallets"; readonly wallets: readonly WalletOption[] }
  | { readonly type: "connecting"; readonly name: string; readonly attempt: number; readonly silent: boolean }
  | { readonly type: "connected"; readonly attempt: number; readonly wallet: WalletOption; readonly account: WalletAccount }
  | { readonly type: "refused"; readonly attempt: number; readonly message: string }
  /** The connected wallet's account changed, or became none when the wallet disconnected. */
  | { readonly type: "account"; readonly account: WalletAccount | null };

/** The wallets there are now, dropping a connection to a wallet that is gone. */
function withWallets(state: WalletState, wallets: readonly WalletOption[]): WalletState {
  if (wallets.length === 0) return { status: "no_wallet" };
  const gone = (wallet: WalletOption): boolean => !wallets.some((w) => w === wallet);
  if (state.status === "connected") return gone(state.wallet) ? { status: "available", wallets } : { ...state, wallets };
  if (state.status === "connecting") return wallets.some((w) => w.name === state.name) ? { ...state, wallets } : { status: "available", wallets };
  if (state.status === "error") return { ...state, wallets };
  return { status: "available", wallets };
}

export function reduce(state: WalletState, action: WalletAction): WalletState {
  switch (action.type) {
    case "wallets":
      return withWallets(state, action.wallets);
    case "connecting": {
      if (state.status === "no_wallet" || !state.wallets.some((w) => w.name === action.name)) return state;
      return { status: "connecting", wallets: state.wallets, name: action.name, attempt: action.attempt, silent: action.silent };
    }
    case "connected":
      return state.status === "connecting" && state.attempt === action.attempt && state.name === action.wallet.name
        ? { status: "connected", wallets: state.wallets, wallet: action.wallet, account: action.account }
        : state;
    case "refused": {
      if (state.status !== "connecting" || state.attempt !== action.attempt) return state;
      // A silent connection that would have prompted is how an untrusted site looks, not a failure to show.
      return state.silent ? { status: "available", wallets: state.wallets } : { status: "error", wallets: state.wallets, message: action.message };
    }
    case "account":
      if (state.status !== "connected") return state;
      return action.account === null ? { status: "available", wallets: state.wallets } : { ...state, account: action.account };
  }
}

export interface WalletStore {
  /** For useSyncExternalStore: the state, and a subscription that is told of every change. */
  subscribe(listener: () => void): () => void;
  getState(): WalletState;
  /** Connects the wallet named, or the only one there is. A silent connection never prompts: it connects when the site is trusted, and ends as `available` otherwise. */
  connect(name?: string, options?: { readonly silent?: boolean }): Promise<void>;
  disconnect(): Promise<void>;
}

/** The app's wallet state and the side effects around it: asking a wallet to connect, and listening to its account. */
export function createWalletStore(source: WalletSource): WalletStore {
  let state = reduce({ status: "no_wallet" }, { type: "wallets", wallets: source.wallets });
  let attempt = 0;
  let unwatch: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const dispatch = (action: WalletAction): void => {
    state = reduce(state, action);
    for (const listener of listeners) listener();
  };
  source.watch((wallets) => dispatch({ type: "wallets", wallets }));

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getState: () => state,
    async connect(name, options = {}) {
      if (state.status === "no_wallet") throw new Error("No Solana wallet is installed in this browser.");
      if (name === undefined && state.wallets.length > 1) throw new Error("Several wallets are installed, so name the one to connect.");
      const wallet = name === undefined ? state.wallets[0] : state.wallets.find((w) => w.name === name);
      if (wallet === undefined) throw new Error(`No wallet named "${name ?? ""}" is installed.`);
      const silent = options.silent === true;
      const id = ++attempt;
      dispatch({ type: "connecting", name: wallet.name, attempt: id, silent });
      try {
        const account = await wallet.connect(silent ? { silent: true } : undefined);
        // A later connect, or a disconnect, superseded this one while the wallet was asking.
        if (id !== attempt) return;
        unwatch?.();
        unwatch = wallet.watch((account) => dispatch({ type: "account", account }));
        dispatch({ type: "connected", attempt: id, wallet, account });
        source.remember(wallet.name);
      } catch (e) {
        if (id !== attempt) return;
        dispatch({ type: "refused", attempt: id, message: e instanceof Error ? e.message : `${wallet.name} did not connect.` });
      }
    },
    async disconnect() {
      if (state.status !== "connected") return;
      const { wallet } = state;
      attempt += 1;
      unwatch?.();
      unwatch = null;
      source.remember(null);
      try {
        await wallet.disconnect();
      } finally {
        dispatch({ type: "account", account: null });
      }
    },
  };
}
