import { describe, expect, test } from "bun:test";
import { fetchBalances } from "./balances";
import { pageSource, type WalletAccount, type WalletOption, type WalletSource, type WalletWindow } from "./standard";
import { createWalletStore, reduce, type WalletState } from "./state";

const A = "BQ72nSv9f3PRyRKCBnHLVrerrv37CYTHm5h3s9VSGQDV";
const B = "9Jbq8zQFE9epRCbzNcv54qhqDgxAdDRTEPppMdf4Qgt7";
type Api = { register(...wallets: unknown[]): void };

const account = (address: string): WalletAccount => ({ address, signMessage: async (m) => m, signTransaction: async (t) => t });

/** A wallet stand-in: records what it is asked, can refuse, and reports account changes to whoever watches. */
function fakeWallet(name: string, { address: address = A, refuse = null }: { readonly address?: string; readonly refuse?: string | null } = {}) {
  const calls: string[] = [];
  const own = account(address);
  const watchers = new Set<(account: WalletAccount | null) => void>();
  const wallet: WalletOption = {
    name,
    icon: null,
    connect: async (options) => {
      calls.push(options?.silent ? "connect silently" : "connect");
      if (refuse !== null) throw new Error(refuse);
      return own;
    },
    disconnect: async () => {
      calls.push("disconnect");
    },
    watch: (onChange) => {
      watchers.add(onChange);
      return () => {
        watchers.delete(onChange);
      };
    },
  };
  return {
    wallet,
    account: own,
    calls,
    changed: (next: string | null) => {
      for (const w of watchers) w(next === null ? null : account(next));
    },
    get watched() {
      return watchers.size;
    },
  };
}

/** A source with `wallets` now, which can grow, and which keeps what is remembered. */
function fakeSource(wallets: readonly WalletOption[]) {
  const listeners = new Set<(wallets: readonly WalletOption[]) => void>();
  let remembered: string | null = null;
  const source: WalletSource = {
    get wallets() {
      return wallets;
    },
    watch: (onRegister) => {
      listeners.add(onRegister);
      return () => {
        listeners.delete(onRegister);
      };
    },
    remembered: () => remembered,
    remember: (name) => {
      remembered = name;
    },
  };
  return {
    source,
    register: (...more: WalletOption[]) => {
      wallets = [...wallets, ...more];
      for (const l of listeners) l(wallets);
    },
  };
}

const available = (wallets: readonly WalletOption[]): WalletState => ({ status: "available", wallets });
const connectedTo = ({ wallet, account }: { readonly wallet: WalletOption; readonly account: WalletAccount }, wallets: readonly WalletOption[]): WalletState =>
  reduce(reduce(available(wallets), { type: "connecting", name: wallet.name, attempt: 1, silent: false }), { type: "connected", attempt: 1, wallet, account });
const phantom = fakeWallet("Phantom");
const solflare = fakeWallet("Solflare", { address: B });
const backpack = fakeWallet("Backpack", { address: B, refuse: "User rejected the request." });
const both = [phantom.wallet, solflare.wallet];

describe("reduce", () => {
  test("with no wallet there is nothing to connect, and the first one registered makes it available", () => {
    const none = reduce({ status: "no_wallet" }, { type: "wallets", wallets: [] });
    expect(none).toEqual({ status: "no_wallet" });
    expect(reduce(none, { type: "wallets", wallets: both })).toEqual(available(both));
  });

  test("a connection goes through connecting to connected, and only the attempt in flight may finish it", () => {
    const connecting = reduce(available(both), { type: "connecting", name: "Phantom", attempt: 1, silent: false });
    expect(connecting).toEqual({ status: "connecting", wallets: both, name: "Phantom", attempt: 1, silent: false });
    const a = account(A);
    const stale = { type: "connected", attempt: 0, wallet: phantom.wallet, account: a } as const;
    expect(reduce(connecting, stale)).toBe(connecting);
    expect(reduce(connecting, { ...stale, attempt: 1 })).toEqual({ status: "connected", wallets: both, wallet: phantom.wallet, account: a });
  });

  test("a wallet that refuses is an error to show, unless the connection was silent", () => {
    const refused = { type: "refused", attempt: 1, message: "User rejected the request." } as const;
    const asking = reduce(available(both), { type: "connecting", name: "Phantom", attempt: 1, silent: false });
    expect(reduce(asking, refused)).toEqual({ status: "error", wallets: both, message: "User rejected the request." });
    const silent = reduce(available(both), { type: "connecting", name: "Phantom", attempt: 1, silent: true });
    expect(reduce(silent, refused)).toEqual(available(both));
  });

  test("a connected wallet that changes its account is followed, and one that loses it is disconnected", () => {
    const connected = connectedTo(solflare, both);
    expect(reduce(connected, { type: "account", account: account(A) })).toMatchObject({ status: "connected", account: { address: A } });
    expect(reduce(connected, { type: "account", account: null })).toEqual(available(both));
  });

  test("a wallet that unregisters is dropped from every state, and takes its connection with it", () => {
    expect(reduce(connectedTo(solflare, both), { type: "wallets", wallets: [phantom.wallet] })).toEqual(available([phantom.wallet]));
    const refused = reduce(reduce(available(both), { type: "connecting", name: "Solflare", attempt: 1, silent: false }), { type: "refused", attempt: 1, message: "locked" });
    expect(reduce(refused, { type: "wallets", wallets: [solflare.wallet] })).toEqual({ status: "error", wallets: [solflare.wallet], message: "locked" });
    expect(reduce(refused, { type: "wallets", wallets: [] })).toEqual({ status: "no_wallet" });
    const asking = reduce(available(both), { type: "connecting", name: "Solflare", attempt: 1, silent: false });
    expect(reduce(asking, { type: "wallets", wallets: [phantom.wallet] })).toEqual(available([phantom.wallet]));
  });
});

describe("createWalletStore", () => {
  test("connecting asks the wallet for its account, follows the account, and remembers the wallet", async () => {
    const { source } = fakeSource(both);
    const store = createWalletStore(source);
    const seen: WalletState["status"][] = [];
    store.subscribe(() => seen.push(store.getState().status));
    await store.connect("Solflare");
    expect(store.getState()).toEqual({ status: "connected", wallets: both, wallet: solflare.wallet, account: solflare.account });
    expect(solflare.calls).toEqual(["connect"]);
    expect(source.remembered()).toBe("Solflare");
    solflare.changed(A);
    expect(store.getState()).toMatchObject({ status: "connected", account: { address: A } });
    expect(seen).toEqual(["connecting", "connected", "connected"]);
  });

  test("disconnecting asks the wallet, forgets it, and stops following its account", async () => {
    const { source } = fakeSource(both);
    const store = createWalletStore(source);
    await store.connect("Phantom");
    expect(phantom.watched).toBe(1);
    await store.disconnect();
    expect(store.getState()).toEqual(available(both));
    expect(phantom.calls).toEqual(["connect", "disconnect"]);
    expect(phantom.watched).toBe(0);
    expect(source.remembered()).toBeNull();
    phantom.changed(A);
    expect(store.getState()).toEqual(available(both));
  });

  test("a wallet that refuses leaves its reason to show, and a silent connection that would prompt leaves nothing", async () => {
    const store = createWalletStore(fakeSource([backpack.wallet]).source);
    await store.connect();
    expect(store.getState()).toEqual({ status: "error", wallets: [backpack.wallet], message: "User rejected the request." });
    expect(backpack.calls).toEqual(["connect"]);
    await store.connect(undefined, { silent: true });
    expect(store.getState()).toEqual(available([backpack.wallet]));
    expect(backpack.calls).toEqual(["connect", "connect silently"]);
  });

  test("of two connections racing, only the later one lands", async () => {
    const pending = Promise.withResolvers<WalletAccount>();
    const slow: WalletOption = { ...phantom.wallet, connect: () => pending.promise };
    const store = createWalletStore(fakeSource([slow, solflare.wallet]).source);
    const first = store.connect("Phantom");
    await store.connect("Solflare");
    pending.resolve(account(A));
    await first;
    expect(store.getState()).toMatchObject({ status: "connected", wallet: { name: "Solflare" }, account: { address: B }, wallets: [{ name: "Phantom" }, { name: "Solflare" }] });
  });

  test("with several wallets the one to connect is named, and the only one needs no name", async () => {
    const store = createWalletStore(fakeSource(both).source);
    await expect(store.connect()).rejects.toThrow("Several wallets are installed");
    await expect(store.connect("Backpack")).rejects.toThrow('No wallet named "Backpack" is installed.');
    await store.connect("Solflare");
    expect(store.getState()).toMatchObject({ status: "connected", wallet: { name: "Solflare" } });
  });

  test("a wallet that registers later joins the list", () => {
    const { source, register } = fakeSource([phantom.wallet]);
    const store = createWalletStore(source);
    expect(store.getState()).toEqual(available([phantom.wallet]));
    register(solflare.wallet);
    expect(store.getState()).toEqual(available(both));
  });
});

/** A registered wallet as the standard defines it. */
function registered(name: string, chains: readonly string[] = ["solana:mainnet"]) {
  const signed: string[] = [];
  const raw = { address: A, publicKey: new Uint8Array(32), chains, features: [] as string[] };
  const listeners = new Set<(properties: { accounts?: readonly unknown[] }) => void>();
  const wallet = {
    name,
    icon: "data:image/svg+xml;base64,PHN2Zy8+",
    chains,
    accounts: [raw],
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async (options?: { silent?: boolean }) => {
          signed.push(`connect${options?.silent ? " silently" : ""}`);
          return { accounts: [raw] };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          signed.push("disconnect");
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event: "change", listener: (properties: { accounts?: readonly unknown[] }) => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async (input: { account: unknown; message: Uint8Array }) => {
          signed.push(`message:${new TextDecoder().decode(input.message)}`);
          return [{ signedMessage: input.message, signature: new Uint8Array(64).fill(9) }];
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (input: { transaction: Uint8Array }) => {
          signed.push(`transaction:${input.transaction.length}`);
          return [{ signedTransaction: new Uint8Array([...input.transaction, 1]) }];
        },
      },
    },
  };
  return {
    wallet,
    signed,
    changed: (accounts: readonly unknown[]) => {
      for (const l of listeners) l({ accounts });
    },
  };
}

/** The page as the handshake needs it: the app's listener for `register-wallet`, and whatever the wallets left listening for `app-ready`. */
function fakePage() {
  const app = new Map<string, (event: Event) => void>();
  const wallets = new Map<string, (event: Event) => void>();
  const win: WalletWindow = {
    addEventListener: (type, listener) => {
      (type === "wallet-standard:register-wallet" ? app : wallets).set(type, listener);
    },
    dispatchEvent: (event) => {
      wallets.get(event.type)?.(event);
      return true;
    },
  };
  /** The page's `register`, as a wallet that loaded first receives it in the `app-ready` event. */
  const registerOf = (event: Event): ((...wallets: unknown[]) => void) | null => {
    const api: unknown = Reflect.get(event, "detail");
    const register = typeof api === "object" && api !== null && "register" in api ? Reflect.get(api, "register") : null;
    return typeof register === "function" ? (...registered) => register(...registered) : null;
  };
  /** Wallets that loaded before the page: they register as soon as it says it is ready. */
  const waiting = (...loaded: unknown[]) => win.addEventListener("wallet-standard:app-ready", (event) => registerOf(event)?.(...loaded));
  /** A wallet that loads after the page, announcing itself. */
  const late = (...arriving: unknown[]) =>
    app.get("wallet-standard:register-wallet")?.(new CustomEvent("wallet-standard:register-wallet", { detail: (api: Api) => api.register(...arriving) }));
  return { win, waiting, late };
}

describe("pageSource", () => {
  test("reads the wallets registered before the page, and those that register after it", () => {
    const page = fakePage();
    page.waiting(registered("Phantom").wallet);
    const source = pageSource(page.win, () => null, null);
    expect(source.wallets.map((w) => w.name)).toEqual(["Phantom"]);
    page.late(registered("Solflare").wallet);
    expect(source.wallets.map((w) => w.name)).toEqual(["Phantom", "Solflare"]);
  });

  test("tells the store about a wallet that registers later, so the button can offer it", () => {
    const page = fakePage();
    page.waiting(registered("Phantom").wallet);
    const store = createWalletStore(pageSource(page.win, () => null, null));
    expect(store.getState()).toMatchObject({ status: "available", wallets: [{ name: "Phantom" }] });
    page.late(registered("Solflare").wallet);
    expect(store.getState()).toMatchObject({ status: "available", wallets: [{ name: "Phantom" }, { name: "Solflare" }] });
  });

  test("a wallet that cannot sign on Solana is left out, and a Phantom that only injected its provider stands in", () => {
    const page = fakePage();
    page.waiting(
      registered("MetaMask", ["eip155:1"]).wallet,
      { name: "Viewer", icon: "data:image/png;base64,", chains: ["solana:mainnet"], accounts: [], features: { "standard:connect": { connect: async () => ({ accounts: [] }) } } },
    );
    const provider = { isPhantom: true, publicKey: null, connect: async () => ({ publicKey: { toString: () => B } }), disconnect: async () => {}, signMessage: async (m: Uint8Array) => ({ signature: m }), signTransaction: async (tx: unknown) => ({ serialize: () => new Uint8Array() }) };
    const source = pageSource(page.win, () => provider, null);
    expect(source.wallets.map((w) => [w.name, w.icon])).toEqual([["Phantom", null]]);
  });

  test("a Phantom that registered with the standard is not read twice through its provider", () => {
    const page = fakePage();
    page.waiting(registered("Phantom").wallet);
    const provider = { isPhantom: true, publicKey: null, connect: async () => ({ publicKey: { toString: () => B } }), disconnect: async () => {}, signMessage: async (m: Uint8Array) => ({ signature: m }), signTransaction: async (tx: unknown) => ({ serialize: () => new Uint8Array() }) };
    expect(pageSource(page.win, () => provider, null).wallets).toHaveLength(1);
  });

  test("connects, signs and follows an account through the standard's features", async () => {
    const page = fakePage();
    const wallet = registered("Backpack");
    page.waiting(wallet.wallet);
    const store = createWalletStore(pageSource(page.win, () => null, null));
    const state = store.getState();
    if (state.status !== "available") throw new Error("Backpack should be available");
    const account = await state.wallets[0]?.connect({ silent: true });
    expect(account?.address).toBe(A);
    expect(await account?.signMessage(new TextEncoder().encode("Sign this message"))).toEqual(new Uint8Array(64).fill(9));
    expect(await account?.signTransaction(new Uint8Array(3))).toEqual(new Uint8Array([0, 0, 0, 1]));
    expect(wallet.signed).toEqual(["connect silently", "message:Sign this message", "transaction:3"]);
    const seen: (string | null)[] = [];
    state.wallets[0]?.watch((a) => seen.push(a === null ? null : a.address));
    wallet.changed([]);
    wallet.changed([{ address: B }]);
    expect(seen).toEqual([null, B]);
  });

  test("remembers the wallet connected last time where the browser lets it", () => {
    const kept = new Map<string, string>();
    const source = pageSource(fakePage().win, () => null, { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); }, removeItem: (k) => { kept.delete(k); } });
    expect(source.remembered()).toBeNull();
    source.remember("Phantom");
    expect(source.remembered()).toBe("Phantom");
    source.remember(null);
    expect(source.remembered()).toBeNull();
  });
});

describe("fetchBalances", () => {
  test("reads what the server says the wallet holds, and rejects with its reason when it refuses", async () => {
    const answers = [
      Response.json({ lamports: "1500000000", usdc: "12500000" }),
      Response.json({ code: "upstream", message: "Solana could not be reached: socket closed" }, { status: 502 }),
      new Response("nope", { status: 500 }),
    ];
    const send = async (): Promise<Response> => answers.shift() ?? Response.json({});
    expect(await fetchBalances(A, send)).toEqual({ lamports: "1500000000", usdc: "12500000" });
    await expect(fetchBalances(A, send)).rejects.toThrow("Solana could not be reached: socket closed");
    await expect(fetchBalances(A, send)).rejects.toThrow("The server answered 500.");
  });
});
