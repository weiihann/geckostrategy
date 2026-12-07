/**
 * Usage: bun --env-file=.env scripts/wallet-preview.ts
 *
 * Proves the wallet connection and the rehearsal in a real browser. A headless Chrome opens the app the server serves
 * (start it first, after bun run build:web: JUPITER_MODE=rehearsal bun --env-file=.env src/server/main.ts), with a
 * Wallet Standard test wallet injected before the page loads. The test wallet holds the keypair from
 * SOLANA_PAYER_SECRET_KEY, signs in the page with WebCrypto, and has no feature that could send anything. The script
 * connects it from the header, reads the balances, runs a rule, opens the Jupiter drawer and rehearses its order,
 * saving a still of each step in OUT (default /tmp/gs-wallet). It prints what the wallet was asked to sign.
 *
 * CHROME names the browser executable; by default the Playwright headless shell in its cache is used. CHROME_LIB, when
 * set, is added to the browser's library path, for a machine that keeps a library Chrome needs somewhere of its own.
 */
import { clickText, openBrowser, testWalletScript } from "./browser";

const APP = process.env.APP_URL ?? "http://localhost:8787";
const OUT = process.env.OUT ?? "/tmp/gs-wallet";
const SENTENCE = "Buy WIF when it hits $0.10, sell at $0.20";

async function main(): Promise<void> {
  const wallet = await testWalletScript();
  const { cdp, close } = await openBrowser(1280, 1040, OUT);
  try {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: wallet });
    await cdp.send("Page.navigate", { url: `${APP}/` });
    await cdp.until(`document.readyState === "complete" && [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Connect wallet")`, 30_000);
    await Bun.sleep(600);
    await cdp.still("01-home-connect");

    await cdp.evaluate(clickText("Connect wallet", true));
    await cdp.until(`document.querySelector(".wb-bal")?.textContent.includes("SOL") ?? false`, 20_000);
    await Bun.sleep(300);
    await cdp.still("02-header-connected");

    await cdp.evaluate(`document.querySelector(".wb-btn").click()`);
    await cdp.until(`document.querySelector(".wb-pop") !== null`, 5_000);
    await cdp.still("03-header-account");
    await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`);
    await cdp.until(`document.querySelector(".wb-pop") === null`, 5_000);

    await cdp.evaluate(`(() => {
      const field = document.querySelector("textarea.input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(SENTENCE)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await Bun.sleep(300);
    await cdp.evaluate(`document.querySelector(".composer .run").click()`);
    await cdp.until(`[...document.querySelectorAll("button")].some((b) => b.textContent.includes("Trade on Jupiter"))`, 120_000);
    await Bun.sleep(500);
    await cdp.evaluate(clickText("Trade on Jupiter", false));
    await cdp.until(`[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Sign and simulate" && !b.disabled)`, 60_000);
    await Bun.sleep(400);
    await cdp.still("04-drawer-ready");

    await cdp.evaluate(clickText("Sign and simulate", true));
    await Bun.sleep(1_600);
    await cdp.still("05-drawer-in-flight");
    await cdp.until(`document.querySelector(".jsim") !== null || document.querySelector(".tweakerr") !== null`, 150_000);
    for (const error of cdp.errors) console.log(`Page error: ${error.slice(0, 300)}`);
    const problem = await cdp.evaluate<string>(`document.querySelector(".tweakerr")?.textContent ?? ""`);
    if (problem !== "") throw new Error(`The drawer failed: ${problem}`);
    await Bun.sleep(500);
    await cdp.still("06-drawer-outcome");
    await cdp.evaluate(`document.querySelector(".drawer").scrollTop = 1_000_000`);
    await Bun.sleep(200);
    await cdp.still("07-drawer-not-sent");

    const log = await cdp.evaluate<string[]>(`window.__testWallet.log`);
    console.log("The test wallet was asked to sign:");
    for (const line of log) console.log(`  ${line.replace(/^message: .*/s, "message: Jupiter's sign-in challenge")}`);
    const messages = log.filter((line) => line.startsWith("message:")).length;
    const transactions = log.filter((line) => line.startsWith("transaction:")).length;
    if (messages !== 1 || transactions !== 1 || log.length !== 2) throw new Error(`Expected one message and one transaction, got ${log.length} asks.`);
    console.log("Outcome shown in the drawer:");
    console.log((await cdp.evaluate<string>(`document.querySelector(".jsim")?.innerText ?? "none"`)).split("\n").map((l) => `  ${l}`).join("\n"));
  } finally {
    await close();
  }
}

await main();
