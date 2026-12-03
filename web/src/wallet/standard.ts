import { z } from "zod";
import { injectedPhantom, publicKeyText, type PhantomProvider } from "./phantom";

/**
 * The Wallet Standard as far as connecting and signing need it, read without an adapter library. Phantom, Solflare and
 * Backpack each register themselves with the page, before or after this code runs, and whichever loads second
 * completes the handshake: the wallet dispatches `wallet-standard:register-wallet`, the page dispatches
 * `wallet-standard:app-ready`. A Phantom that only injected its older provider is read through that instead.
 */

const REMEMBERED = "gs.wallet";

/** A wallet's connected account, which signs as that account and nothing else. */
export interface WalletAccount {
  readonly address: string;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  /** Signs the transaction's bytes and answers the signed bytes. */
  signTransaction(transaction: Uint8Array): Promise<Uint8Array>;
}

/** One installed wallet, narrowed to what the app asks of it. */
export interface WalletOption {
  readonly name: string;
  /** The wallet's own icon as a data URL, when it gave one. */
  readonly icon: string | null;
  /** Asks the wallet for its account. With `silent`, a wallet that would prompt refuses instead. */
  connect(options?: { readonly silent?: boolean }): Promise<WalletAccount>;
  disconnect(): Promise<void>;
  /** Reports each change of the wallet's account, null when it has none. Returns what stops the reports. */
  watch(onChange: (account: WalletAccount | null) => void): () => void;
}

/** Where the app's one wallet state reads the browser: the wallets registered, those that register later, and the one connected last time. */
export interface WalletSource {
  readonly wallets: readonly WalletOption[];
  watch(onRegister: (wallets: readonly WalletOption[]) => void): () => void;
  /** The name of the wallet connected last time, when the browser kept it. */
  remembered(): string | null;
  remember(name: string | null): void;
}

const Registered = z.object({
  name: z.string().min(1),
  icon: z.string().optional(),
  chains: z.array(z.string()).optional(),
  features: z.record(z.string(), z.unknown()),
});
/** A wallet feature's method. What it takes and answers is checked at each call, since each feature differs. */
type Method = (input: unknown, ...more: unknown[]) => unknown;
const Method = z.custom<Method>((value) => typeof value === "function");
const Features = z.object({
  "standard:connect": z.object({ connect: Method }).optional(),
  "standard:disconnect": z.object({ disconnect: Method }).optional(),
  "standard:events": z.object({ on: Method }).optional(),
  "solana:signMessage": z.object({ signMessage: Method }).optional(),
  "solana:signTransaction": z.object({ signTransaction: Method }).optional(),
});
const Account = z.object({ address: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/) });
/** The standard's connect answers its accounts; wallets written to its first version answer the array itself. */
const Connected = z.union([z.object({ accounts: z.array(z.unknown()) }), z.array(z.unknown())]);
const Changed = z.object({ accounts: z.array(z.unknown()).optional() });
const SignedMessages = z.array(z.object({ signature: z.instanceof(Uint8Array) }));
const SignedTransactions = z.array(z.object({ signedTransaction: z.instanceof(Uint8Array) }));

/** What a wallet answered, read with `schema`, or an error naming the wallet when it answered something else. */
function answered<T>(schema: z.ZodType<T>, answer: unknown, wallet: string): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new Error(`${wallet} answered in a shape GeckoStrategy does not know.`);
  return parsed.data;
}

/** The registered wallet as a WalletOption, or null when it cannot connect and sign on Solana. */
function standardWallet(value: unknown): WalletOption | null {
  const wallet = Registered.safeParse(value);
  if (!wallet.success || !wallet.data.chains?.some((chain) => chain.startsWith("solana:"))) return null;
  const features = Features.parse(wallet.data.features);
  const connect = features["standard:connect"]?.connect;
  const signMessage = features["solana:signMessage"]?.signMessage;
  const signTransaction = features["solana:signTransaction"]?.signTransaction;
  if (connect === undefined || signMessage === undefined || signTransaction === undefined) return null;
  const name = wallet.data.name;

  /** The answer asked for: each call names one account, so the wallet answers one. */
  const one = <T>(answers: readonly T[], what: string): T => {
    const first = answers[0];
    if (first === undefined) throw new Error(`${name} returned no ${what}.`);
    return first;
  };
  const accountOf = (raw: unknown): WalletAccount | null => {
    const parsed = Account.safeParse(raw);
    if (!parsed.success) return null;
    return {
      address: parsed.data.address,
      signMessage: async (message) => one(answered(SignedMessages, await signMessage({ account: raw, message }), name), "signature").signature,
      signTransaction: async (transaction) => one(answered(SignedTransactions, await signTransaction({ account: raw, transaction }), name), "signed transaction").signedTransaction,
    };
  };
  const firstAccount = (accounts: readonly unknown[]): WalletAccount | null => {
    const raw = accounts[0];
    return raw === undefined ? null : accountOf(raw);
  };

  return {
    name,
    icon: wallet.data.icon ?? null,
    async connect(options) {
      const connected = Connected.parse(await connect(options));
      const account = firstAccount(Array.isArray(connected) ? connected : connected.accounts);
      if (account === null) throw new Error(`${name} has no account to connect.`);
      return account;
    },
    disconnect: async () => {
      await features["standard:disconnect"]?.disconnect(undefined);
    },
    watch(onChange) {
      const on = features["standard:events"]?.on;
      if (on === undefined) return () => {};
      const stop = on("change", (properties: unknown) => {
        const changed = Changed.safeParse(properties);
        if (changed.success && changed.data.accounts !== undefined) onChange(firstAccount(changed.data.accounts));
      });
      return typeof stop === "function" ? () => stop() : () => {};
    },
  };
}

/** Phantom's older provider as a WalletOption. */
function legacyPhantom(provider: PhantomProvider): WalletOption {
  const accountOf = (address: string): WalletAccount => ({
    address,
    signMessage: async (message) => (await provider.signMessage(message)).signature,
    // web3.js loads only when a transaction is signed, so opening the page never downloads it for this.
    signTransaction: async (transaction) => {
      const { VersionedTransaction } = await import("@solana/web3.js");
      return (await provider.signTransaction(VersionedTransaction.deserialize(transaction))).serialize();
    },
  });
  return {
    name: "Phantom",
    icon: null,
    async connect(options) {
      const { publicKey } = await provider.connect(options?.silent ? { onlyIfTrusted: true } : undefined);
      const address = publicKeyText(publicKey);
      if (address === null) throw new Error("Phantom has no account to connect.");
      return accountOf(address);
    },
    disconnect: () => provider.disconnect(),
    watch(onChange) {
      // The older provider has no way to stop its events, so they last as long as the page.
      provider.on?.("accountChanged", (key) => {
        const address = publicKeyText(key);
        onChange(address === null ? null : accountOf(address));
      });
      provider.on?.("disconnect", () => onChange(null));
      return () => {};
    },
  };
}

/** The page as the handshake needs it: the two window methods the standard's events use. */
export interface WalletWindow {
  addEventListener(type: string, listener: (event: Event) => void): void;
  dispatchEvent(event: Event): boolean;
}
interface Keep {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * The page's wallets. Those registered already answer the page's `app-ready` event at once; those that load later
 * dispatch `register-wallet`. A Phantom that only injected its older provider, which `injected` reads, stands in when
 * none registered under that name. `storage` keeps the wallet connected last time; null when the browser refuses.
 */
export function pageSource(win: WalletWindow, injected: () => unknown, storage: Keep | null): WalletSource {
  let wallets: readonly WalletOption[] = [];
  const listeners = new Set<(wallets: readonly WalletOption[]) => void>();
  const register = (...registered: unknown[]) => {
    for (const value of registered) {
      const wallet = standardWallet(value);
      if (wallet !== null && !wallets.some((w) => w.name === wallet.name)) wallets = [...wallets, wallet];
    }
    for (const listener of listeners) listener(wallets);
  };
  win.addEventListener("wallet-standard:register-wallet", (event) => {
    const detail: unknown = Reflect.get(event, "detail");
    if (typeof detail === "function") detail({ register });
  });
  win.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
  const provider = injectedPhantom(injected());
  if (!wallets.some((w) => w.name === "Phantom") && provider !== null) wallets = [...wallets, legacyPhantom(provider)];
  return {
    get wallets() {
      return wallets;
    },
    watch: (onRegister) => {
      listeners.add(onRegister);
      return () => {
        listeners.delete(onRegister);
      };
    },
    remembered: () => {
      try {
        return storage?.getItem(REMEMBERED) ?? null;
      } catch {
        return null;
      }
    },
    remember: (name) => {
      try {
        if (name === null) storage?.removeItem(REMEMBERED);
        else storage?.setItem(REMEMBERED, name);
      } catch {
        // The browser refused to keep it; the wallet is simply asked again next time.
      }
    },
  };
}
