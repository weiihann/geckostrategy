/**
 * Usage: APP_URL=https://geckostrategy.fly.dev COPY_WALLET=<address> bun --env-file=.env scripts/readme-shots.ts
 *
 * Makes the README's four screenshots from the app as it is today, each at the viewport the README shows it and only
 * once the page has finished drawing. A headless Chrome runs the RSI rule chip on WIF and takes result.png at the result
 * and whatif.png at its Nearby values grid. A second one types Copy and the COPY_WALLET address, copies the wallet's
 * most traded token over the last 14 days, and takes copy-result.png at the top of the page. A third connects the
 * Wallet Standard test wallet from browser.ts, runs a price rule on WIF, opens the Jupiter drawer, rehearses the order,
 * and takes jupiter.png at the simulated result. Every still waits for the chart's reveal to settle and for the fonts
 * and images to load. The four are written to a temporary folder and moved into OUT only when all four exist, and the
 * script ends by printing the CoinGecko credits each page reports under Data used. That is not what this run spent. A
 * run the site had stored repeats what its first execution spent.
 *
 * APP_URL defaults to http://localhost:8787. COPY_WALLET is the Solana wallet the third still copies. OUT names the
 * output folder and defaults to docs/screenshots. MAX_CREDITS is what a run may spend, 250 by default: past it the run
 * stops before its next still and leaves the stills it made in a temporary folder.
 *
 * CHROME names the browser executable; by default the Playwright headless shell in its cache is used. CHROME_LIB, when
 * set, is added to the browser's library path, for a machine that keeps a library Chrome needs somewhere of its own.
 */
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { clickText, openBrowser, testWalletScript, type Cdp } from "./browser";

/** Past this many CoinGecko credits the run stops before its next still. MAX_CREDITS sets it. */
const MAX_CREDITS = Number(process.env.MAX_CREDITS ?? 250);
const APP = process.env.APP_URL ?? "http://localhost:8787";
const OUT = process.env.OUT ?? "docs/screenshots";
/** The four stills, in the order the script makes them. */
const SHOTS = ["result", "whatif", "copy-result", "jupiter"] as const;
type Shot = (typeof SHOTS)[number];
const RSI_CHIP = "RSI rule";
const COPY_WINDOW = "Last 14 days";
const JUPITER_IDEA = "Buy WIF when it hits $0.10, sell at $0.20";
/**
 * The height of copy-result.png's viewport. The still is the top of the page, and the risk strip lies under the replay
 * row, where a frame of 900 slices through it. At 868 the frame ends above the strip.
 */
const COPY_HEIGHT = 868;

/** The reveal takes about a second. A chart still playing after this long is stuck, and its still would be half drawn. */
const REVEAL_MS = 15_000;
/** A cold run reads a period of candles from CoinGecko before the result shows. */
const RUN_MS = 180_000;
/** A token logo comes from another site, which can be slow to answer. */
const LOAD_MS = 20_000;

const CARD = ".lab .left .card";
const REPLAY = 'section[aria-label="Replay"]';
const PERIOD_SPLIT = 'section[aria-label="Across the period"]';
/** The line Across the period ends with when one window alone made money. */
const CALLOUT = `${PERIOD_SPLIT} .ps-note`;
/** `document.querySelector` for a selector inside a page script, quoted so the script stays one expression. */
const find = (selector: string): string => `document.querySelector(${JSON.stringify(selector)})`;
const HOME_READY = `document.readyState === "complete" && ${find('[role="group"][aria-label="Example rules"] button')} !== null && [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Connect wallet")`;
const RUN_FAILED = ".stage.error";
const GRID_READY = `${find("section.whatif")}?.getAttribute("aria-busy") === "false" && ${find(".wi-grid .wi-cell.wait")} === null`;
/** The line the grid shows in place of a grid, when the plan has no pair of settings to vary or the grid failed. */
const GRID_REFUSED = "section.whatif > .fine:first-child";
const COPY_FORM = 'section[aria-label="Copy a wallet"]';
const COPY_READY = `(() => {
  const form = ${find(COPY_FORM)};
  const chosen = form.querySelector('button.copy-period[aria-pressed="true"]');
  const copy = form.querySelector(".copy-actions .btn.primary");
  return chosen.textContent.trim() === ${JSON.stringify(COPY_WINDOW)} && form.querySelector("#copy-token") !== null && !copy.disabled;
})()`;
const FONTS_LOADED = `document.fonts.status === "loaded"`;
const IMAGES_LOADED = `[...document.images].every((img) => img.complete)`;
/** Two animation frames: the one that lays out what changed, and the one that shows it. */
const PAINTED = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`;

/** Puts `text` in the composer, as wallet-preview.ts types its sentence. */
const typed = (text: string): string => `(() => {
  const field = document.querySelector("textarea.input");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(text)});
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
})()`;

/** Scrolls so the element `selector` names sits `top` pixels below the top of the viewport, where someone scrolling to it leaves it. */
const scrolledTo = (selector: string, top: number): string =>
  `(() => { window.scrollTo(0, ${find(selector)}.getBoundingClientRect().top + window.scrollY - ${top}); return true; })()`;
/**
 * Scrolls the result to the top of the viewport, in line with the card beside it. Across the period can end in a
 * callout: when it would be cut at those sixteen pixels the frame goes flush to keep it whole, and when even that
 * cannot hold it the callout is left two pixels below the edge, out of the frame and never cut.
 */
const RESULT_SCROLLED = `(() => {
  const top = ${find(".result")}.getBoundingClientRect().top;
  const callout = ${find(CALLOUT)}?.getBoundingClientRect();
  const from = (edge) => callout[edge] - top;
  const offset = callout === undefined ? 16 : from("bottom") <= innerHeight ? 0 : Math.max(16, innerHeight - from("top") + 2);
  window.scrollTo(0, top + scrollY - offset);
  return true;
})()`;
/** Whether any of the callout is in the frame, since then the still has to hold it whole. */
const CALLOUT_IN_FRAME = `(() => { const box = ${find(CALLOUT)}?.getBoundingClientRect(); return box !== undefined && box.top < innerHeight; })()`;

/** What the chart's replay button and playhead read. `position` and `end` are the playhead's value and the end of its track. */
const Replay = z.object({ button: z.string().nullable(), position: z.string().nullable(), end: z.string().nullable() });
/** The Data used disclosure of a result. `rows` are its endpoints' lines, and each ends in the credits it took. */
const DataUsed = z.object({ summary: z.string(), rows: z.array(z.string()) });

/** Runs one still's work, so a failure names the still it came from. */
async function named<T>(shot: Shot, make: () => Promise<T>): Promise<T> {
  try {
    return await make();
  } catch (error) {
    throw new Error(`${shot}.png: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * Waits until the page expression `ready` holds. An element matching `refusal` ends the wait at once with its text,
 * because the page has said it will not go on.
 */
async function waitFor(cdp: Cdp, what: string, ready: string, timeoutMs: number, refusal?: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.evaluate<boolean>(ready)) return;
    const said = refusal === undefined ? "" : await cdp.evaluate<string>(`${find(refusal)}?.textContent.trim() ?? ""`);
    if (said !== "") throw new Error(`the page said: ${said}`);
    await Bun.sleep(150);
  }
  throw new Error(`the page never showed ${what}, in ${timeoutMs / 1000} s.`);
}

/**
 * Makes sure the tab counts as the one in front. A tab Chrome counts as hidden draws late or never and stops its
 * animation frames, so its still would not show what a person looking at the tab would see.
 */
async function inFront(cdp: Cdp): Promise<void> {
  const visibility = () => cdp.evaluate<string>("document.visibilityState");
  if ((await visibility()) === "visible") return;
  await cdp.send("Page.bringToFront");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const state = await visibility();
  if (state !== "visible") throw new Error(`Chrome reports the tab as ${state}, so the page would not draw what a person looking at it would see.`);
}

/** Waits for the fonts and every image, then for the frame that shows them. */
async function drawn(cdp: Cdp): Promise<void> {
  await waitFor(cdp, "the page's fonts", FONTS_LOADED, LOAD_MS);
  await waitFor(cdp, "the page's images", IMAGES_LOADED, LOAD_MS);
  await cdp.evaluate<boolean>(PAINTED);
}

/** Opens the app with nothing kept from an earlier visit: no history, so the sidebar stays closed. */
async function openApp(cdp: Cdp): Promise<void> {
  await cdp.send("Page.navigate", { url: `${APP}/` });
  await waitFor(cdp, "the home page", HOME_READY, 30_000);
  await inFront(cdp);
  await drawn(cdp);
}

/**
 * Waits for the chart's reveal to finish. The reveal ends on an animation frame, so the wait goes by what the chart
 * shows, and fails with the chart's own state when the button still reads Pause.
 */
async function settled(cdp: Cdp): Promise<void> {
  const now = async (): Promise<z.infer<typeof Replay>> => {
    const chart = await cdp.evaluate<unknown>(`(() => {
      const stage = ${find(REPLAY)};
      return { button: stage.querySelector("button").textContent.trim(), position: stage.querySelector("input[type=range]").value, end: stage.querySelector("input[type=range]").max };
    })()`);
    return Replay.parse(chart);
  };
  const deadline = Date.now() + REVEAL_MS;
  for (let chart = await now(); chart.button !== "Play" || chart.end === null || chart.position !== chart.end; chart = await now()) {
    if (Date.now() > deadline) {
      throw new Error(`the chart's reveal never settled in ${REVEAL_MS / 1000} s: its replay button reads ${chart.button ?? "nothing"} with the playhead at ${chart.position ?? "?"} of ${chart.end ?? "?"}.`);
    }
    await Bun.sleep(100);
  }
}

/** Waits for the run on the page to finish, its chart to settle and the page to finish drawing. */
async function resultSettled(cdp: Cdp): Promise<void> {
  await waitFor(cdp, "the run's result", `${find(`${REPLAY} button`)} !== null`, RUN_MS, RUN_FAILED);
  await settled(cdp);
  await drawn(cdp);
}

/** The CoinGecko credits the result on the page reports under Data used. */
async function credits(cdp: Cdp): Promise<number> {
  const used = DataUsed.parse(await cdp.evaluate<unknown>(`({ summary: ${find("details.rdata summary")}?.textContent ?? "", rows: [...document.querySelectorAll("details.rdata .pmeta")].map((row) => row.textContent ?? "") })`));
  if (used.summary === "") throw new Error("the result shows no Data used, so its CoinGecko credits cannot be read.");
  const spent = used.rows.reduce((sum, row) => sum + Number(/(\d+) credits?/.exec(row)?.[1] ?? 0), 0);
  console.log(`Data used on this page: ${used.summary.trim()}, ${spent} CoinGecko ${spent === 1 ? "credit" : "credits"}.`);
  return spent;
}

/** What a still has to hold. `whole` lies entirely in the frame, `begun` has started inside it, and `within` frames them in place of the viewport. */
interface Frame {
  readonly whole: readonly string[];
  readonly begun?: readonly string[];
  readonly within?: string;
}

/**
 * Takes a still half a second after the last change, once the tab is in front and the page has painted, and only when
 * the frame holds everything it has to, so no still goes out with the page cut short.
 */
async function capture(cdp: Cdp, shot: Shot, frame: Frame): Promise<void> {
  await Bun.sleep(500);
  await inFront(cdp);
  await cdp.evaluate<boolean>(PAINTED);
  const placed = await cdp.evaluate<unknown>(`(() => {
    const frame = ${frame.within === undefined ? "{ top: 0, bottom: innerHeight, left: 0, right: innerWidth }" : `${find(frame.within)}.getBoundingClientRect()`};
    const place = (selector, edge) => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      return box !== undefined && box.top >= frame.top && box[edge] <= frame.bottom && box.left >= frame.left && box.right <= frame.right;
    };
    return [...${JSON.stringify(frame.whole)}.filter((selector) => !place(selector, "bottom")), ...${JSON.stringify(frame.begun ?? [])}.filter((selector) => !place(selector, "top"))];
  })()`);
  const cutOff = z.string().array().parse(placed);
  if (cutOff.length > 0) throw new Error(`these are missing from the page or cut off by the edge of the frame: ${cutOff.join(", ")}.`);
  await cdp.still(shot);
}

/** The selectors in `selectors` that have an element on the page. */
async function present(cdp: Cdp, selectors: readonly string[]): Promise<string[]> {
  return z.string().array().parse(await cdp.evaluate<unknown>(`${JSON.stringify(selectors)}.filter((selector) => document.querySelector(selector) !== null)`));
}

/** result.png and whatif.png: the RSI rule's run, at the result and at its Nearby values grid. */
async function ruleShots(staging: string): Promise<number> {
  const { cdp, close } = await openBrowser(1440, 900, staging);
  try {
    const spent = await named("result", async () => {
      await openApp(cdp);
      await cdp.evaluate(`[...document.querySelectorAll('[role="group"][aria-label="Example rules"] button')].find((b) => b.textContent.includes(${JSON.stringify(RSI_CHIP)})).click()`);
      await resultSettled(cdp);
      const spent = await credits(cdp);
      const fee = await cdp.evaluate<string>(`${find(`${CARD} .tmeta`)}?.textContent ?? ""`);
      if (!/fee [\d.]+%/.test(fee)) throw new Error(`the token card does not show the fee the run charged: ${fee}`);
      await cdp.evaluate(RESULT_SCROLLED);
      const callout = await cdp.evaluate<boolean>(CALLOUT_IN_FRAME);
      await capture(cdp, "result", { whole: [CARD, ".verdict", REPLAY, ".risk", `${PERIOD_SPLIT} .ps-head`, `${PERIOD_SPLIT} .ps-grid`, ...(callout ? [CALLOUT] : [])] });
      return spent;
    });
    await named("whatif", async () => {
      await waitFor(cdp, "the Nearby values grid", GRID_READY, RUN_MS, GRID_REFUSED);
      await cdp.evaluate(scrolledTo(PERIOD_SPLIT, 16));
      // The grid ends in its holdout line and its standout line only for some runs.
      const lines = await present(cdp, [".wi-holdout", ".wi-say"]);
      await capture(cdp, "whatif", { whole: [PERIOD_SPLIT, ".wi-grid", ".wi-legend", ...lines, ".thead"], begun: [".event"] });
    });
    return spent;
  } finally {
    await close();
  }
}

/** copy-result.png: the copy of `wallet`'s most traded token over the window closest to two weeks, at the top of the page. */
async function copyShot(staging: string, wallet: string): Promise<number> {
  const { cdp, close } = await openBrowser(1440, COPY_HEIGHT, staging);
  try {
    return await named("copy-result", async () => {
      await openApp(cdp);
      await cdp.evaluate(typed(`Copy ${wallet}`));
      await waitFor(cdp, "the composer to read the Copy line", `${find(".cstatus")}?.textContent.includes("Opens Copy a wallet") ?? false`, 5_000);
      await cdp.evaluate(`document.querySelector("textarea.input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
      await waitFor(cdp, "the Copy a wallet form", `${find(COPY_FORM)} !== null`, 10_000);
      // Chosen at once, before the form reads the wallet over the seven days it opens on.
      await cdp.evaluate(clickText(COPY_WINDOW, true));
      await waitFor(cdp, "the wallet's most traded token", COPY_READY, RUN_MS, ".copy-status.bad");
      await cdp.evaluate(`document.querySelector(".copy-actions .btn.primary").click()`);
      await resultSettled(cdp);
      const spent = await credits(cdp);
      await cdp.evaluate(`(() => { window.scrollTo(0, 0); return true; })()`);
      await capture(cdp, "copy-result", { whole: ["header.top", "textarea.input", CARD, ".verdict", REPLAY] });
      return spent;
    });
  } finally {
    await close();
  }
}

/** Scrolls the drawer, which scrolls on its own, by the least that brings its simulated result whole into view, as a person scrolls to read it. */
const DRAWER_ON_RESULT = `(() => {
  const drawer = ${find(".drawer")};
  const over = ${find(".drawer .jsim")}.getBoundingClientRect().bottom + 24 - drawer.getBoundingClientRect().bottom;
  if (over > 0) drawer.scrollTop += over;
  return true;
})()`;

/** jupiter.png: the steps wallet-preview.ts performs, stopped at the simulated result. */
async function jupiterShot(staging: string, testWallet: string): Promise<number> {
  const { cdp, close } = await openBrowser(1280, 1040, staging);
  try {
    return await named("jupiter", async () => {
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: testWallet });
      await openApp(cdp);
      await cdp.evaluate(clickText("Connect wallet", true));
      await waitFor(cdp, "the wallet's balances", `${find(".wb-bal")}?.textContent.includes("SOL") ?? false`, 20_000);
      await cdp.evaluate(typed(JUPITER_IDEA));
      await Bun.sleep(300);
      await cdp.evaluate(`document.querySelector(".composer .run").click()`);
      await resultSettled(cdp);
      await cdp.evaluate(clickText("Trade on Jupiter", false));
      await waitFor(cdp, "the drawer's Sign and simulate button", `[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Sign and simulate" && !b.disabled)`, 60_000, ".tweakerr");
      await Bun.sleep(400);
      await cdp.evaluate(clickText("Sign and simulate", true));
      await waitFor(cdp, "the simulated result", `${find(".jsim")} !== null`, 150_000, ".tweakerr");
      for (const error of cdp.errors) console.log(`Page error: ${error.slice(0, 300)}`);
      await cdp.evaluate(DRAWER_ON_RESULT);
      await capture(cdp, "jupiter", { whole: [".drawer .jsteps-done", ".drawer .jsim"], within: ".drawer" });
      return credits(cdp);
    });
  } finally {
    await close();
  }
}

/** Moves a finished still into OUT. From /tmp into the repo is a move between two filesystems, which a rename cannot make. */
function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if (!z.object({ code: z.literal("EXDEV") }).safeParse(error).success) throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}

async function main(): Promise<void> {
  const wallet = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "COPY_WALLET must be a Solana wallet address.").parse(process.env.COPY_WALLET);
  console.log(`copy-result.png copies the wallet ${wallet.slice(0, 4)}…${wallet.slice(-4)}.`);
  const testWallet = await testWalletScript();
  const staging = mkdtempSync(join(tmpdir(), "gs-readme-shots-"));
  const steps: readonly (readonly [stills: string, make: () => Promise<number>])[] = [
    ["result.png and whatif.png", () => ruleShots(staging)],
    ["copy-result.png", () => copyShot(staging, wallet)],
    ["jupiter.png", () => jupiterShot(staging, testWallet)],
  ];
  const cost: string[] = [];
  let total = 0;
  for (const [stills, make] of steps) {
    const spent = await make();
    cost.push(`${stills} ${spent}`);
    total += spent;
    if (total > MAX_CREDITS) throw new Error(`the stills made so far used ${total} CoinGecko credits, past the ${MAX_CREDITS} this run may spend, so it stopped here. They are in ${staging}.`);
  }
  mkdirSync(OUT, { recursive: true });
  for (const shot of SHOTS) move(join(staging, `${shot}.png`), join(OUT, `${shot}.png`));
  rmdirSync(staging);
  console.log(`README stills in ${OUT}: ${SHOTS.map((shot) => `${shot}.png`).join(", ")}.`);
  console.log(`CoinGecko credits each page reports under Data used: ${cost.join(", ")}. Total ${total}. That is not what this run spent. A run the site had stored repeats what its first execution spent.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
