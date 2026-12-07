/**
 * A headless Chrome driven over the DevTools protocol, with no browser library: its launch, the wait for its page, a
 * client that runs page scripts and takes stills, and the Wallet Standard test wallet a page can connect to.
 *
 * CHROME names the browser executable; by default the Playwright headless shell in its cache is used. CHROME_LIB, when
 * set, is added to the browser's library path, for a machine that keeps a library Chrome needs somewhere of its own.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { z } from "zod";

/** No browser command takes this long unless the page is gone. */
const COMMAND_TIMEOUT_MS = 30_000;
const CHROME =
  process.env.CHROME ??
  `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fromBase58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(BASE58.indexOf(c));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  const ones = text.length - text.replace(/^1+/, "").length;
  return Uint8Array.from([...new Array<number>(ones).fill(0), ...bytes]);
}

/** The test wallet, injected before the page's own scripts run. It registers through the Wallet Standard's two events, whichever order they come in. */
const testWallet = (seed: Uint8Array, address: string): string => `
(() => {
  const log = [];
  window.__testWallet = { log };
  const note = (kind, detail) => { log.push(kind + ": " + detail); };
  const seed = Uint8Array.from(atob("${Buffer.from(seed).toString("base64")}"), (c) => c.charCodeAt(0));
  // An Ed25519 private key as PKCS#8: the 16-byte header, then the 32-byte seed.
  const pkcs8 = new Uint8Array([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32, ...seed]);
  let key = null;
  const ready = crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", false, ["sign"]).then((k) => { key = k; });
  const sign = async (bytes) => new Uint8Array(await crypto.subtle.sign("Ed25519", key, bytes));
  const account = { address: "${address}", publicKey: new Uint8Array(32), chains: ["solana:mainnet"], features: ["solana:signMessage", "solana:signTransaction"] };
  const listeners = new Set();
  const changed = () => { for (const l of listeners) l({ accounts: wallet.accounts }); };
  const wallet = {
    name: "Test Wallet",
    icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="#c2410c"/><circle cx="16" cy="16" r="6.5" fill="none" stroke="#fff" stroke-width="3"/></svg>'),
    chains: ["solana:mainnet"],
    accounts: [],
    version: "1.0.0",
    features: {
      "standard:connect": { version: "1.0.0", async connect() { await ready; wallet.accounts = [account]; changed(); return { accounts: wallet.accounts }; } },
      "standard:disconnect": { version: "1.0.0", async disconnect() { wallet.accounts = []; changed(); } },
      "standard:events": { version: "1.0.0", on(event, listener) { if (event !== "change") return () => {}; listeners.add(listener); return () => listeners.delete(listener); } },
      "solana:signMessage": { version: "1.0.0", async signMessage(input) { await ready; note("message", new TextDecoder().decode(input.message)); return [{ signedMessage: input.message, signature: await sign(input.message) }]; } },
      "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], async signTransaction(input) {
        await ready;
        const wire = input.transaction;
        // A transaction on the wire: the shortvec count of its signatures, a 64-byte slot for each, then the message.
        const count = wire[0] & 0x7f;
        if ((wire[0] & 0x80) !== 0 || count < 1 || wire.length < 1 + 64 * count) throw new Error("the test wallet signs transactions of up to 127 signers, and this one starts with " + wire[0] + " of " + wire.length + " bytes");
        note("transaction", wire.length + " bytes, " + count + " signature slots");
        const signed = new Uint8Array(wire);
        signed.set(await sign(wire.subarray(1 + 64 * count)), 1);
        return [{ signedTransaction: signed }];
      } },
    },
  };
  const register = (api) => api.register(wallet);
  window.addEventListener("wallet-standard:app-ready", (event) => register(event.detail));
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
})();
`;

/**
 * The page script that injects the test wallet. The wallet holds the keypair from SOLANA_PAYER_SECRET_KEY, signs in
 * the page with WebCrypto, and has no feature that could send anything. The script is parsed here first and never run.
 * One the page cannot parse registers no wallet, and the page then says only that none is installed.
 */
export async function testWalletScript(): Promise<string> {
  const SecretKey = z.string().min(1).transform(fromBase58).refine((bytes) => bytes.length === 64, "a Solana keypair is 64 bytes");
  const secret = SecretKey.parse(process.env.SOLANA_PAYER_SECRET_KEY);
  const keypair = await Keypair.fromSecretKey(secret);
  const script = testWallet(secret.subarray(0, 32), keypair.publicKey.toBase58());
  try {
    // Compiled as a function body and never called, which is the parse alone.
    new Function(script);
  } catch (error) {
    throw new Error(`The test wallet script does not parse, so the page would register no wallet: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return script;
}

/** The Chrome DevTools Protocol over one page's WebSocket: commands with ids, and the page's errors kept for the report. */
export class Cdp {
  private readonly socket: WebSocket;
  private next = 0;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** Errors and exceptions the page itself logged. */
  readonly errors: string[] = [];
  private readonly opened = Promise.withResolvers<void>();

  constructor(
    url: string,
    /** The folder still() writes to. */
    private readonly stills: string,
  ) {
    this.socket = new WebSocket(url);
    this.socket.onopen = () => this.opened.resolve();
    this.socket.onmessage = (event) => this.receive(JSON.parse(String(event.data)));
  }

  private receive(raw: unknown): void {
    const reply = z.object({ id: z.number().optional() }).safeParse(raw);
    if (!reply.success || reply.data.id === undefined) {
      const logged = z
        .object({
          method: z.string(),
          params: z.object({
            type: z.string().optional(),
            exceptionDetails: z.object({ text: z.string(), exception: z.object({ description: z.string().optional() }).optional() }).optional(),
            args: z.array(z.object({ value: z.unknown().optional(), description: z.string().optional() })).optional(),
          }),
        })
        .safeParse(raw);
      if (logged.success && (logged.data.method === "Runtime.exceptionThrown" || (logged.data.method === "Runtime.consoleAPICalled" && logged.data.params.type === "error"))) {
        const p = logged.data.params;
        this.errors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? (p.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" "));
      }
      return;
    }
    const message = z.object({ id: z.number(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional() }).parse(raw);
    const pending = this.waiting.get(message.id);
    if (pending === undefined) return;
    this.waiting.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }

  async send(method: string, params: object = {}): Promise<unknown> {
    await this.opened.promise;
    const id = ++this.next;
    const answer = Promise.withResolvers<unknown>();
    this.waiting.set(id, answer);
    this.socket.send(JSON.stringify({ id, method, params }));
    const timer = setTimeout(() => {
      this.waiting.delete(id);
      answer.reject(new Error(`${method} did not answer in ${COMMAND_TIMEOUT_MS} ms.`));
    }, COMMAND_TIMEOUT_MS);
    return answer.promise.finally(() => clearTimeout(timer));
  }

  /** Evaluates `expression` in the page and returns its JSON value. Throws with the page's own error. */
  async evaluate<T>(expression: string): Promise<T> {
    const reply = z
      .object({ result: z.object({ value: z.unknown().optional() }), exceptionDetails: z.object({ text: z.string(), exception: z.object({ description: z.string().optional() }).optional() }).optional() })
      .parse(await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }));
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value as T;
  }

  async until(what: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate<boolean>(what)) return;
      await Bun.sleep(250);
    }
    throw new Error(`Timed out waiting for: ${what}`);
  }

  async still(name: string): Promise<void> {
    const shot = z.object({ data: z.string() }).parse(await this.send("Page.captureScreenshot", { format: "png" }));
    await Bun.write(`${this.stills}/${name}.png`, Buffer.from(shot.data, "base64"));
    console.log(`Still: ${this.stills}/${name}.png`);
  }
}

/** A page script that clicks the first button or link whose text is, or contains, `text`. */
export const clickText = (text: string, exact: boolean): string =>
  `(() => { const el = [...document.querySelectorAll("button, a")].find((b) => ${exact ? "b.textContent.trim() === " + JSON.stringify(text) : "b.textContent.includes(" + JSON.stringify(text) + ")"}); if (!el) throw new Error("no control reads " + ${JSON.stringify(text)}); el.click(); return true; })()`;

/** A headless Chrome's page, in a viewport `width` by `height` at device scale 1. `close` ends the browser and removes its profile folder. */
export interface Browser {
  readonly cdp: Cdp;
  readonly close: () => Promise<void>;
}

/** Launches a headless Chrome and connects to its page. Still names passed to the page resolve inside `stills`. */
export async function openBrowser(width: number, height: number, stills: string): Promise<Browser> {
  /** Chosen at run time, so a browser left over from an earlier run cannot be mistaken for this one's. */
  const debugPort = 9340 + Math.floor(Math.random() * 50);
  if (!(await Bun.file(CHROME).exists())) throw new Error(`No browser at ${CHROME}; name one in CHROME.`);

  const profile = mkdtempSync(join(tmpdir(), "gs-chrome-"));
  const chrome = Bun.spawn({
    cmd: [CHROME, `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, "--no-sandbox", "--disable-gpu", "--hide-scrollbars", `--window-size=${width},${height}`, "about:blank"],
    stdout: "ignore",
    stderr: "ignore",
    // A machine may keep a library Chrome needs outside its usual paths; CHROME_LIB names where.
    env: { ...process.env, LD_LIBRARY_PATH: [process.env.LD_LIBRARY_PATH, process.env.CHROME_LIB].filter(Boolean).join(":") },
  });
  /** Ends the browser and, once it has gone, takes its profile folder with it, so a run leaves nothing behind. */
  const close = async (): Promise<void> => {
    chrome.kill();
    await chrome.exited;
    rmSync(profile, { recursive: true, force: true });
  };
  try {
    let page: string | null = null;
    for (let tries = 0; page === null && tries < 80; tries++) {
      await Bun.sleep(250);
      const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json()).catch(() => []);
      const list = z.array(z.object({ type: z.string(), webSocketDebuggerUrl: z.string() })).safeParse(targets);
      if (list.success) page = list.data.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? null;
    }
    if (page === null) throw new Error("Chrome did not open its debugging port.");

    const cdp = new Cdp(page, stills);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    return { cdp, close };
  } catch (error) {
    await close();
    throw error;
  }
}
