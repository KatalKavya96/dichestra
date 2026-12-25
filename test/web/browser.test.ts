import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import type { Hub } from "../../src/web/hub.js";
import { scriptedModel } from "../coordinator/helpers.js";
import { projectWithHistory, prompt } from "../eval/helpers.js";
import { PLAN, startServer } from "./helpers.js";

interface Window {
  axe: typeof axe;
}

const executablePath = [
  process.env.CHROME_PATH,
  "/opt/pw-browsers/chromium",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((file) => file && existsSync(file));

describe.runIf(executablePath)("in a browser", { timeout: 60_000 }, () => {
  let browser: Browser | undefined;
  // Chrome's first start can take over ten seconds on a busy machine. Its own limit is the shorter one,
  // because that error comes with Chrome's output.
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: executablePath as string, timeout: 60_000 });
  }, 70_000);
  afterAll(() => browser?.close());

  async function open(url: string) {
    if (!browser) throw new Error("The browser did not start");
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    context.setDefaultTimeout(15_000);
    onTestFinished(() => context.close());
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(message.text());
    });
    await page.goto(url);
    return { page, problems };
  }
  /** Checks a page for barriers in both color schemes, and keeps a picture of it if asked to. */
  const inspect = async (page: Page, name: string) => {
    await page.evaluate(axe.source);
    for (const colorScheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const { violations } = await page.evaluate(() => (globalThis as unknown as Window).axe.run());
      const found = violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`);
      expect(found, `${name}, ${colorScheme}`).toEqual([]);
    }
    const dir = process.env.SCREENSHOTS;
    if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`) });
  };

  const choose = async (page: Page, name: string) => {
    await page.getByRole("button", { name: "Panels" }).click();
    await page.locator(".menu").getByRole("button", { name, exact: true }).click();
  };

  it("runs a goal without the terminal", async () => {
    const { model } = scriptedModel([
      [
        ["list_files", {}],
        ["read_file", { path: "app.txt" }],
      ],
      [["submit_plan", PLAN]],
      "Both parts are **ready**. ![x](https://evil.example/leak)",
    ]);
    const { server, repo } = await startServer(model);
    const { page, problems } = await open(server.url);
    await page.getByText("What should change in").waitFor();
    // The secret must not stay in the address bar.
    expect(page.url()).not.toContain("#");
    await inspect(page, "1-welcome");

    await page.getByLabel("Goal").fill("Add a health endpoint");
    await page.keyboard.press("Enter");
    const chat = page.locator(".chat");
    await chat.getByText("Build the API and describe it").waitFor();
    await inspect(page, "2-plan");
    await chat.getByRole("button", { name: "Start 2 tasks" }).click();

    const accept = chat.getByRole("button", { name: "Merge into my branch" });
    await accept.waitFor();
    expect(await chat.locator(".thread-card").allInnerTexts()).toEqual([
      expect.stringContaining("Ready"),
      expect.stringContaining("Ready"),
    ]);
    expect(await chat.locator(".coordinator img").count()).toBe(0);

    await chat.getByRole("button", { name: "Add the endpoint" }).click();
    await page.locator(".events").getByText("Adding the route").waitFor();
    await inspect(page, "3-thread");
    await chat.getByRole("button", { name: "View all changes" }).click();
    await page.locator(".diff .add").getByText("GET /health").waitFor();
    await inspect(page, "4-diff");

    await accept.click();
    await chat.getByText("Merged into main.").waitFor();
    expect(await readFile(path.join(repo, "docs.txt"), "utf8")).toBe("Health\n");

    // The layout is saved a moment after the last change. A reload brings everything back.
    await page.waitForTimeout(800);
    await page.reload();
    await chat.getByText("Merged into main.").waitFor();
    await page.locator(".diff .add").getByText("GET /health").waitFor();
    expect(problems).toEqual([]);
  });

  it("replays a finished run without calling anything", async () => {
    const reading: [string, unknown][] = [["read_file", { path: "app.txt" }]];
    const { model, seen } = scriptedModel([reading, [["submit_plan", PLAN]], "Both are ready."]);
    const { server } = await startServer(model);
    const { page, problems } = await open(server.url);
    await page.getByLabel("Goal").fill("Add a health endpoint");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Start 2 tasks" }).click();
    await page.getByRole("button", { name: "Merge into my branch" }).waitFor();
    await page.getByText("Both are ready.").waitFor();

    await page.locator(".chat").getByRole("button", { name: "Trace" }).click();
    const trace = page.locator(".trace");
    await trace.getByRole("button", { name: /^read_file app.txt/ }).click();
    await trace.locator("pre", { hasText: "one" }).first().waitFor();
    await inspect(page, "5-trace");
    expect(await trace.locator(".trace-row.is-wait").innerText()).toContain("Waiting for you");

    // At the moment the plan arrived, it was open and nothing had been built.
    await trace.getByRole("button", { name: /^Waiting for you/ }).click();
    await trace.getByRole("button", { name: "Show everything as it was then" }).click();
    const chat = page.locator(".chat");
    await chat.locator(".status", { hasText: "Waiting for you" }).waitFor();
    expect(await chat.locator(".thread-card").count()).toBe(0);
    // What is over cannot be decided again.
    expect(await page.getByRole("button", { name: "Start 2 tasks" }).count()).toBe(0);
    await inspect(page, "6-replay");

    await page.getByLabel("Speed").selectOption("20");
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await chat.getByText("Both are ready.").waitFor();
    expect(await page.getByRole("button", { name: "Merge into my branch" }).count()).toBe(0);
    await page.getByRole("button", { name: "Back to the present" }).click();
    await page.getByRole("button", { name: "Merge into my branch" }).waitFor();
    expect(seen).toHaveLength(3);
    expect(problems).toEqual([]);
  });

  it("shows each vendor's own numbers in a tab of its own", async () => {
    const { server } = await startServer(scriptedModel([]).model);
    const { page, problems } = await open(server.url);
    await choose(page, "Accounts");
    const accounts = page.locator(".accounts");
    await accounts.getByText("It has not reported any yet").waitFor();
    await accounts.getByRole("tab", { name: "Claude Code" }).press("ArrowRight");
    await accounts.getByText("34% used").waitFor();
    await inspect(page, "7-accounts");
    expect(await accounts.getByRole("link").getAttribute("href")).toContain("chatgpt.com");
    expect(problems).toEqual([]);
  });

  it("gives roles to models from a provider that was added in a form", async () => {
    const api = createServer((_, res) => {
      const data = [{ id: "small" }, { id: "large", context_length: 128_000 }];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data }));
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    onTestFinished(() => void api.close());
    const ready = () => scriptedModel([[["report_ready", { word: "ready" }]], "Done"]).model;
    const { server, repo } = await startServer((name) => ({ ...ready(), id: name }));
    const { page, problems } = await open(server.url);
    await page.getByRole("button", { name: "Choose who plans" }).click();
    const models = page.locator(".models");

    await models.getByText("Add a provider").click();
    await models.getByLabel("Name", { exact: true }).fill("Lab");
    const address = `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1`;
    await models.getByLabel("Address of its API").fill(address);
    await models.getByRole("button", { name: "Connect and add" }).click();
    await models.getByText("Lab is in the list above").waitFor();
    await models.locator("summary", { hasText: "Lab" }).click();
    await models.getByText("128,000 tokens").waitFor();

    // With a button, with the mouse, and with the keyboard.
    const plans = models.locator(".role", { hasText: "Plans" });
    const reviews = models.locator(".role", { hasText: "Reviews" });
    await models.getByRole("button", { name: "Let small plan" }).click();
    await plans.getByText("small").waitFor();
    const grip = models.getByRole("button", { name: "Drag large" });
    await grip.scrollIntoViewIfNeeded();
    const from = await grip.boundingBox();
    if (!from) throw new Error("The grip is not visible");
    await page.mouse.move(from.x + 5, from.y + 5);
    await page.mouse.down();
    await page.mouse.move(from.x + 40, from.y - 20, { steps: 5 });
    const to = await reviews.boundingBox();
    if (!to) throw new Error("The role is not visible");
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await models.locator(".role.is-target", { hasText: "Reviews" }).waitFor();
    await inspect(page, "8-models");
    await page.mouse.up();
    await reviews.getByText("large").waitFor();

    // The model first glides back to its place, and nothing else can be dragged until then.
    await page.locator("[data-dnd-dragging]").waitFor({ state: "detached" });
    await models.getByRole("button", { name: "Drag Codex" }).press("Enter");
    const target = models.locator(".role.is-target", { hasText: "Reviews" });
    for (const key of [...Array(5).fill("ArrowUp"), ...Array(12).fill("ArrowRight")]) {
      if (await target.count()) break;
      await page.waitForTimeout(100); // it moves at most once per frame
      await page.keyboard.press(key);
    }
    await target.waitFor();
    await page.keyboard.press("Enter");
    await reviews.getByText("Codex").waitFor();

    await models.getByRole("checkbox", { name: "Codex gets tasks" }).click();
    await models.getByText("Off", { exact: true }).waitFor();
    await models.getByRole("button", { name: "Let the agents review each other" }).click();
    await models.getByText("Nobody would review the work of Claude Code").waitFor();
    const saved = await readFile(path.join(repo, ".dichestra", "team.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({
      ...{ planner: "lab/small", reviewer: "codex" },
      agents: { claude: { on: true }, codex: { on: false } },
    });
    // The browser itself logs every refused request as an error.
    expect(problems.filter((text) => !text.includes("409"))).toEqual([]);
  });

  it("keeps a goal within a budget, and lets a backup take over", async () => {
    const planner = scriptedModel([[["report_ready", { word: "ready" }]], "Done"]);
    const backup = scriptedModel([
      [["report_ready", { word: "ready" }]],
      "Done",
      [["submit_plan", { ...PLAN, tasks: [{ ...PLAN.tasks[0], difficulty: "easy" }] }]],
      "The endpoint is there.",
    ]);
    const byName = (name: string) => (name === "openai/gpt-5-mini" ? backup : planner).model;
    const { server } = await startServer((name) => ({ ...byName(name), id: name }));
    const { page, problems } = await open(server.url);
    await page.getByRole("button", { name: "Choose who plans" }).click();
    const models = page.locator(".models");
    // There is no key, so the agent's sign-in is used.
    await models.locator(".role", { hasText: "Plans" }).getByText("With your sign-in").waitFor();
    await models.getByRole("button", { name: "Let it take over: Codex" }).waitFor();
    const save = async (label: string, text: string) => {
      const field = models.getByLabel(label, { exact: true });
      await field.fill(text);
      await field.press("Enter");
    };
    await save("Budget for one goal, in dollars", "a lot");
    await models.getByText("Too small").waitFor();
    await save("Budget for one goal, in dollars", "4");
    await models.getByText("Codex does not say what it costs").waitFor();
    await save("Model for Codex", "gpt-5");
    await models.getByText("Codex does not say what it costs").waitFor({ state: "detached" });
    await save("Model of Claude Code for easy tasks", "haiku");
    const post = (change: object) =>
      page.evaluate(async (body) => {
        const headers = { authorization: `Bearer ${sessionStorage.getItem("dichestra-token")}` };
        return (await fetch("/api/team", { method: "POST", headers, body })).status;
      }, JSON.stringify(change));
    expect(await post({ planner: "openai/gpt-5" })).toBe(200);
    expect(await post({ backup: "openai/gpt-5-mini" })).toBe(200);
    await page.waitForTimeout(800); // until the layout is saved
    await page.reload();
    await models.locator(".role", { hasText: "Takes over" }).getByText("gpt-5-mini").waitFor();
    await inspect(page, "8-budget");

    // The first planner has no replies left, so the backup has to plan.
    await page.getByLabel("Goal", { exact: true }).fill("Add a health endpoint");
    await page.keyboard.press("Enter");
    await page.getByText("openai/gpt-5-mini takes over").waitFor();
    await page.getByText("easy", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Start the agent" }).click();
    await page.getByText("The endpoint is there.").waitFor();
    await page.getByText("of $4.00 spent").waitFor();
    await inspect(page, "9-spent");
    expect(problems.filter((text) => !text.includes("40"))).toEqual([]);
  });

  it("compares line-ups on the project's own history", async () => {
    const { repo, solution, write } = await projectWithHistory();
    const { server } = await startServer(scriptedModel([]).model, repo);
    const { page, problems } = await open(server.url);
    await page.getByRole("button", { name: "Compare agents and models" }).click();
    const panel = page.locator(".audit");
    await panel.getByText("There are no tasks yet").waitFor();
    const task = {
      ...{ id: "greeting", type: "bug", commit: solution, tests: ["test/greet.test.sh"] },
      prompt: prompt({ write: { "greet.txt": "hello\n" } }, { write: { "greet.txt": "no\n" } }),
    };
    const lineups = {
      claude: { agents: { claude: {} } },
      codex: { agents: { codex: { model: "gpt-5" } } },
    };
    const evals = { budgetUsd: 2, lineups, tasks: [task, { ...task, id: "again" }] };
    await write({ "dichestra.evals.json": JSON.stringify(evals) });
    await panel.getByRole("button", { name: "Read dichestra.evals.json again" }).click();
    await panel.getByRole("button", { name: "Start 4 attempts for at most $2" }).click();
    await panel.getByText("claude did better than codex on 2 tasks").waitFor();
    await panel.getByRole("row", { name: "greeting" }).getByText("Not solved").waitFor();
    await panel.getByText("Why 2 attempts failed").click();
    await inspect(page, "11-evals");
    expect(problems).toEqual([]);
  });

  it("sends a change request back to the coordinator", async () => {
    const smaller = { ...PLAN, summary: "Only the API", tasks: PLAN.tasks.slice(0, 1) };
    const { model, results } = scriptedModel([[["submit_plan", PLAN]], [["submit_plan", smaller]]]);
    const { server } = await startServer(model);
    const { page } = await open(server.url);
    await page.getByLabel("Goal").fill("Add a health endpoint");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "Needs you" }).click();
    const needsYou = page.locator(".approvals");
    await needsYou.getByRole("button", { name: "Ask for changes" }).click();
    await page.keyboard.type("Skip the docs");
    await needsYou.getByRole("button", { name: "Send to the coordinator" }).click();
    await needsYou.getByRole("button", { name: "Start the agent" }).waitFor();
    expect(results(1)[0]?.content).toContain("Skip the docs");
  });

  it("moves, closes and restores panels without dragging", async () => {
    const { server } = await startServer(scriptedModel([]).model);
    const { page, problems } = await open(server.url);
    const groups = page.locator(".dv-groupview");
    await page.locator(".dv-tab", { hasText: "Usage" }).click();
    expect(await groups.count()).toBe(2);
    await choose(page, "Move to the next group");
    expect(await groups.count()).toBe(1);
    await choose(page, "Split below");
    expect(await groups.count()).toBe(2);
    await choose(page, "Close");
    expect(await page.locator(".meter, .dv-tab:has-text('Usage')").count()).toBe(0);
    await choose(page, "Usage");
    await page.locator(".dv-tab", { hasText: "Usage" }).waitFor();
    expect(problems).toEqual([]);
  });

  it("sorts the tasks by progress, and brings back a closed panel", async () => {
    const { model } = scriptedModel([[["submit_plan", PLAN]], "Both are ready."]);
    const { server } = await startServer(model);
    const { page, problems } = await open(server.url);
    await choose(page, "Tasks");
    await page.getByLabel("Goal").fill("Add a health endpoint");
    await page.keyboard.press("Enter");
    const column = (name: string) => page.locator(".board").getByRole("region", { name });
    await column("To start").getByText("Add the endpoint").waitFor();
    await page.getByRole("button", { name: "Start 2 tasks" }).click();
    await column("Ready").getByText("Add the endpoint").waitFor();
    await column("Ready").getByText("Describe the endpoint").waitFor();

    await choose(page, "Watch the agents");
    await page.locator(".events").getByText("Adding the route").waitFor();
    await inspect(page, "9-watch");
    expect(await page.getByRole("tab").allInnerTexts()).toEqual(
      ["Tasks", "api", "docs"].map((name) => expect.stringContaining(name)),
    );

    // Closing a panel with the keyboard leaves the focus on another one, and can be undone.
    await page.keyboard.press("F6");
    await page.keyboard.press("F6");
    const focused = () => page.locator(":focus").getAttribute("aria-label");
    expect(await focused()).toBe("api");
    await page.keyboard.press("Delete");
    await page.locator(".toast").getByText("Closed “api”").waitFor();
    expect(["Tasks", "docs"]).toContain(await focused());
    await page.getByRole("button", { name: "Undo" }).click();
    await page.getByRole("tab", { name: "api" }).waitFor();
    expect(await focused()).toBe("api");

    await choose(page, "Review and decide");
    await page.locator(".diff .add").getByText("GET /health").waitFor();
    await page.getByRole("button", { name: "Merge into my branch" }).waitFor();
    await inspect(page, "10-decide");
    expect(problems).toEqual([]);
  });

  it("shows what an audit measured", async () => {
    const { server } = await startServer(scriptedModel([]).model);
    const { page, problems } = await open(server.url);
    await page.getByRole("button", { name: "Find out what your Python tests miss" }).click();
    const panel = page.locator(".audit");
    await panel.getByLabel("Files or folders with code").fill("shop");
    await panel.getByRole("button", { name: "Measure" }).click();
    await page.locator(".chat").getByText('There is no committed Python code in "shop"').waitFor();

    // The measuring itself has its own tests, with the real tools.
    const { hub } = server as unknown as { hub: Hub };
    let seq = 0;
    const push = (type: string, data: object) =>
      hub.push("20990101-000000-ab12", {
        ...{ seq: seq++, at: new Date().toISOString(), thread: "coordinator", type },
        data: { type, ...data },
      });
    const file = "shop/pricing.py";
    push("goal", { goal: "Audit shop", audit: true });
    push("measured", {
      ...{ when: "before", durationMs: 1000 },
      coverage: [{ file, lines: 8, covered: 8, missing: [] }],
      mutants: {
        ...{ total: 500, tested: 4, killed: 3, unclear: 0 },
        survivors: [
          {
            ...{ name: "x", file, line: 6, reached: true },
            diff: `--- ${file}\n+++ ${file}\n@@ -1 +1 @@\n-if n >= 10:\n+if n > 10:`,
          },
        ],
      },
      unsafe: [
        {
          ...{ rule: "B602", name: "shell", file, line: 5, severity: "high", confidence: "high" },
          ...{ problem: "Starts a shell", code: "call(name, shell=True)" },
        },
      ],
    });
    push("plan_submitted", { number: 1, plan: PLAN });
    await panel.getByText("The tests notice 3 of 4 small changes to the code (75%).").waitFor();
    await panel.getByText("4 of 500 possible changes were tried").waitFor();
    await panel.getByText("1 missed change in").click();
    expect(await panel.locator("pre").innerText()).toBe("-if n >= 10:\n+if n > 10:");
    await panel.getByText("Starts a shell").waitFor();
    // Nobody could answer a change request, because no model made this plan.
    await page.getByRole("button", { name: "Start 2 tasks" }).waitFor();
    expect(await page.getByRole("button", { name: "Ask for changes" }).count()).toBe(0);
    await inspect(page, "11-audit");
    expect(problems).toEqual([]);
  });

  it("explains a link that does not work", async () => {
    const { server } = await startServer(scriptedModel([]).model);
    const { page } = await open(`${new URL(server.url).origin}/#wrong`);
    await page.getByText("This link does not work").waitFor();
  });
});
