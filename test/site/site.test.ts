import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import { type Browser, type BrowserContextOptions, chromium } from "playwright-core";
import { build, type PreviewServer, preview } from "vite";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { type Agent, ballAt } from "../../site/src/motion.js";
import { BALL } from "../../site/src/track.js";

interface Window {
  axe: typeof axe;
}

const root = fileURLToPath(new URL("../../site/", import.meta.url));
const executablePath = [
  process.env.CHROME_PATH,
  "/opt/pw-browsers/chromium",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((file) => file && existsSync(file));

describe("the balls in the block", () => {
  const gap = (chapter: number, released: number) => {
    const [a, b] = (["claude", "codex"] as Agent[]).map((agent) =>
      ballAt(agent, chapter, released),
    );
    if (!a || !b) throw new Error("Expected two balls");
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  };

  it("never touch on their way to the last pin", () => {
    for (let chapter = -1; chapter <= 6; chapter += 0.01) {
      expect(gap(chapter, 0), `chapter ${chapter.toFixed(2)}`).toBeGreaterThan(2 * BALL);
    }
  });

  it("never touch on their way into your branch", () => {
    for (let released = 0; released <= 1; released += 0.01) {
      expect(gap(6, released), `released ${released.toFixed(2)}`).toBeGreaterThan(2 * BALL);
    }
  });
});

describe.runIf(executablePath)("the landing page", { timeout: 60_000 }, () => {
  let browser: Browser | undefined;
  let server: PreviewServer | undefined;
  let outDir: string | undefined;
  beforeAll(async () => {
    outDir = await mkdtemp(path.join(tmpdir(), "dichestra-site-"));
    await build({ root, logLevel: "warn", build: { outDir, emptyOutDir: true } });
    server = await preview({
      ...{ root, logLevel: "warn", build: { outDir } },
      preview: { port: 0, host: "127.0.0.1" },
    });
    browser = await chromium.launch({
      executablePath: executablePath as string,
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
      timeout: 60_000,
    });
  }, 90_000);
  afterAll(async () => {
    await browser?.close();
    await server?.close();
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  async function open(options: BrowserContextOptions) {
    const url = server?.resolvedUrls?.local[0];
    if (!browser || !url) throw new Error("The browser or the server did not start");
    const context = await browser.newContext({ reducedMotion: "reduce", ...options });
    onTestFinished(() => context.close());
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    await page.goto(url);
    return { page, problems };
  }

  it("draws the block, and merges only after a click", async () => {
    const { page, problems } = await open({ viewport: { width: 1000, height: 700 } });
    await page.waitForSelector(".live", { state: "attached" });
    const status = page.locator("#merged");
    await page.locator("#merge").scrollIntoViewIfNeeded();
    expect(await status.textContent()).toBe("");
    await page.locator("#merge").click();
    expect(await status.textContent()).toBe("Both changes are on your branch.");
    expect(problems).toEqual([]);
  });

  it("has no barriers", async () => {
    const { page } = await open({ viewport: { width: 1280, height: 800 } });
    await page.evaluate(axe.source);
    const { violations } = await page.evaluate(() => (globalThis as unknown as Window).axe.run());
    expect(violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`)).toEqual([]);
  });

  it("fits a small phone", async () => {
    const { page } = await open({ viewport: { width: 360, height: 700 } });
    const wider = await page.evaluate("document.documentElement.scrollWidth - innerWidth");
    expect(wider).toBeLessThanOrEqual(0);
  });

  it("shows which tests notice a mistake", async () => {
    const { page } = await open({});
    const verdict = page.locator("#verdict");
    await page.locator("#operator").click();
    expect(await verdict.textContent()).toContain("That is a gap");
    await page.locator("#add-test").click();
    expect(await verdict.textContent()).toContain("Caught");
  });

  it("keeps its text and picture without JavaScript", async () => {
    const { page } = await open({ javaScriptEnabled: false });
    expect(await page.locator("h1").isVisible()).toBe(true);
    expect(await page.locator(".view img").isVisible()).toBe(true);
  });
});
