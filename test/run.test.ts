import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeCodeAdapter } from "../src/agents/claude-code.js";
import { codexAdapter } from "../src/agents/codex.js";
import type { AgentEvent } from "../src/agents/types.js";
import { Budget, type BudgetState } from "../src/budget/budget.js";
import type { LogEntry } from "../src/event-log.js";
import { git } from "../src/git.js";
import { findOverlaps, run } from "../src/run.js";
import { addWorktree, collectChanges } from "../src/worktree.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempRepo } from "./helpers.js";

const limits = { timeoutMs: 10_000 };
const thread = (id: "claude" | "codex", script: object) => ({
  id,
  adapter: (id === "claude" ? claudeCodeAdapter : codexAdapter)(FAKE_AGENT),
  prompt: JSON.stringify(script),
});

it("runs two agents on the same files without them seeing each other", async () => {
  const cwd = await tempRepo();
  const report = await run({
    cwd,
    limits,
    threads: [
      thread("claude", {
        write: { "app.txt": "claude\n", "a.txt": "a\n" },
        emit: [claudeResult()],
      }),
      thread("codex", { write: { "app.txt": "codex\n" }, emit: [codexTurn] }),
    ],
  });

  expect(report.threads.map((t) => t.status)).toEqual(["completed", "completed"]);
  expect(report.threads.map((t) => t.files)).toEqual([["a.txt", "app.txt"], ["app.txt"]]);
  expect(report.overlaps).toEqual([{ file: "app.txt", threads: ["claude", "codex"] }]);
  // The user's own checkout is untouched.
  expect(await readFile(path.join(cwd, "app.txt"), "utf8")).toBe("one\n");
  expect(await git(cwd, ["status", "--porcelain"])).toBe("");
});

it("reports one agent's failure without losing the other's work", async () => {
  const cwd = await tempRepo();
  const report = await run({
    cwd,
    limits,
    threads: [
      thread("claude", { stderr: "crashed", exit: 1 }),
      thread("codex", { write: { "b.txt": "b\n" }, emit: [codexTurn] }),
    ],
  });
  expect(report.threads).toMatchObject([
    { status: "failed", files: [] },
    { status: "completed", files: ["b.txt"] },
  ]);
});

it("survives an agent that breaks its own checkout", async () => {
  const report = await run({
    cwd: await tempRepo(),
    limits,
    threads: [
      thread("claude", { write: { ".git": "broken" }, emit: [claudeResult()] }),
      thread("codex", { write: { "b.txt": "b\n" }, emit: [codexTurn] }),
    ],
  });
  expect(report.threads).toMatchObject([
    { status: "failed", files: [] },
    { status: "completed", files: ["b.txt"] },
  ]);
  expect(report.threads[0]?.text).toContain("Could not collect changes");
});

it("logs every event in order, with the vendor's original", async () => {
  const cwd = await tempRepo();
  const report = await run({
    cwd,
    limits,
    threads: [thread("claude", { emit: [claudeResult()] })],
  });
  const entries = (await readFile(report.logFile, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LogEntry);
  expect(entries.map((e) => e.type)).toEqual([
    "run_started",
    "thread_started",
    "result",
    "thread_finished",
    "run_finished",
  ]);
  expect(entries.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
  expect(entries[2]?.raw).toEqual(claudeResult());
});

it("lets one agent use what the other shared, and keeps it for the next run", async () => {
  const cwd = await tempRepo();
  const fact = { content: "The login route is POST /session", source: "src/login.ts" };
  const share = [
    ["fact_add", fact],
    ["message_send", { to: "codex", kind: "fyi", summary: "Route is settled" }],
  ];
  const receive = [
    ["message_read", { wait_seconds: 10 }],
    ["fact_search", { query: "login route" }],
  ];
  const events: string[] = [];
  const report = await run({
    cwd,
    limits,
    shareMemory: true,
    threads: [
      thread("claude", { mcp: share, emit: [claudeResult()] }),
      thread("codex", { mcp: receive, emit: [codexTurn] }),
    ],
    onEvent: (id, event) => events.push(`${id} ${event.type}`),
  });
  expect(report.threads).toMatchObject([
    { status: "completed", unreadMessages: 0 },
    { status: "completed", unreadMessages: 0 },
  ]);
  const answers = await readFile(
    path.join(report.threads[1]?.worktree.path ?? "", "answers.json"),
    "utf8",
  );
  expect(JSON.parse(answers)).toMatchObject([
    { messages: [{ from: "claude", summary: "Route is settled" }] },
    { facts: [{ author: "claude", ...fact }] },
  ]);
  expect(events).toEqual(expect.arrayContaining(["claude fact_added", "claude message_sent"]));

  // The next run is told about the fact without asking.
  const prompt = JSON.stringify({ emit: [claudeResult({ result: "login" })] });
  const next = await run({
    cwd,
    limits,
    shareMemory: true,
    threads: [{ ...thread("claude", {}), prompt }],
  });
  expect(await readFile(next.logFile, "utf8")).toContain(fact.content);
});

it("gives competing agents no way to see each other", async () => {
  const report = await run({
    cwd: await tempRepo(),
    limits,
    threads: [thread("claude", { emit: [claudeResult()] })],
  });
  const log = await readFile(report.logFile, "utf8");
  expect(log).not.toContain("teammate");
  expect(claudeCodeAdapter().command({ prompt: "", cwd: "", limits }).args).not.toContain(
    "--mcp-config",
  );
});

it("warns when an agent cannot enforce the turn limit", async () => {
  const warnings: string[] = [];
  await run({
    cwd: await tempRepo(),
    limits: { ...limits, maxTurns: 3 },
    threads: [thread("claude", { emit: [claudeResult()] }), thread("codex", { emit: [codexTurn] })],
    onEvent: (id, event) => event.type === "warning" && warnings.push(id),
  });
  expect(warnings).toEqual(["codex"]);
});

it("collects commits, uncommitted edits, new files and deletions in one patch", async () => {
  const repo = await tempRepo();
  const base = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const worktree = await addWorktree(repo, "r1", "t1", base);
  await writeFile(path.join(worktree.path, "app.txt"), "committed\n");
  await git(worktree.path, ["commit", "-qam", "agent commit"]);
  await writeFile(path.join(worktree.path, "new file.txt"), "new\n");
  await rm(path.join(worktree.path, "old.txt"));

  const { patch, files } = await collectChanges(worktree);
  expect(files).toEqual(["app.txt", "new file.txt", "old.txt"]);
  // The agent's staging area is left as it was.
  expect(await git(worktree.path, ["diff", "--cached", "--name-only"])).toBe("");

  // The patch is complete: applying it to the base gives the agent's exact files.
  await writeFile(path.join(repo, "work.patch"), patch);
  await git(repo, ["apply", "work.patch"]);
  expect(await readFile(path.join(repo, "app.txt"), "utf8")).toBe("committed\n");
  expect(await readFile(path.join(repo, "new file.txt"), "utf8")).toBe("new\n");
  await expect(readFile(path.join(repo, "old.txt"))).rejects.toThrow();
});

it("removes the first worktree if the second cannot be created", async () => {
  const cwd = await tempRepo();
  // Two threads with one id want the same path and branch.
  await expect(
    run({ cwd, limits, threads: [thread("claude", {}), thread("claude", {})] }),
  ).rejects.toThrow();
  expect((await git(cwd, ["worktree", "list"])).trim().split("\n")).toHaveLength(1);
  expect((await git(cwd, ["branch", "--list", "dx/*"])).trim()).toBe("");
});

it("rejects a base that is not a commit", async () => {
  const cwd = await tempRepo();
  await expect(run({ cwd, limits, baseRef: "nope", threads: [] })).rejects.toThrow("nope");
});

it("finds no overlap between separate files", () => {
  expect(
    findOverlaps([
      { id: "a", files: ["x"] },
      { id: "b", files: ["y"] },
    ]),
  ).toEqual([]);
});

it("works from the command line", async () => {
  const cwd = await tempRepo();
  const cli = path.resolve("dist/cli.js");
  const env = {
    ...process.env,
    DICHESTRA_CLAUDE_BIN: FAKE_AGENT,
    DICHESTRA_CODEX_BIN: FAKE_AGENT,
  };
  const args = [
    ...[cli, "run", "--claude", JSON.stringify({ emit: [claudeResult()] })],
    ...["--codex", JSON.stringify({ stderr: "Not logged in", exit: 1 })],
  ];
  const { code, stdout } = await new Promise<{ code: unknown; stdout: string }>((resolve) => {
    execFile(process.execPath, args, { cwd, env }, (error, out) => {
      resolve({ code: error?.code ?? 0, stdout: out });
    });
  });
  expect(code).toBe(1);
  expect(stdout).toContain("Claude Code: completed");
  expect(stdout).toContain("Codex: failed");
  expect(stdout).toContain("Not logged in");
});

it("does not start agents when nobody can approve the plan", async () => {
  const cwd = await tempRepo();
  const args = [path.resolve("dist/cli.js"), "goal", "Build it"];
  const failure = await new Promise<{ code: unknown; stderr: string }>((resolve) => {
    execFile(process.execPath, args, { cwd }, (error, _, stderr) => {
      resolve({ code: error?.code ?? 0, stderr });
    });
  });
  expect(failure).toMatchObject({ code: 2, stderr: expect.stringContaining("--yes") });
});

const both = [claudeCodeAdapter(FAKE_AGENT), codexAdapter(FAKE_AGENT)].map((adapter) => ({
  adapter,
}));

it("lets another agent finish, in the same checkout, what one could not", async () => {
  const cwd = await tempRepo();
  const switches: AgentEvent[] = [];
  const report = await run({
    ...{ cwd, limits, others: both },
    threads: [
      // Both get this script, so the second one fails too. What counts is that it was asked.
      thread("claude", { write: { "a.txt": "half\n" }, stderr: "Plan limit reached", exit: 1 }),
      // Reaching our own limit is no reason to spend more.
      thread("codex", {
        emit: [{ type: "turn.failed", error: { message: "budget reached" } }],
      }),
    ],
    onEvent: (id, event) => {
      if (event.type === "switched") switches.push({ ...event, reason: `${id}: ${event.reason}` });
    },
  });
  expect(switches).toMatchObject([
    {
      ...{ from: "Claude Code", to: "Codex" },
      reason: expect.stringContaining("claude: Plan limit reached"),
    },
  ]);
  expect(report.threads).toMatchObject([
    { agent: "Codex", files: ["a.txt"] },
    { agent: "Codex", limit: "budget" },
  ]);
});

it("sets money aside for each agent, and counts what it really cost", async () => {
  const states: BudgetState[] = [];
  const budget = new Budget(1, (state) => states.push(state));
  await run({
    cwd: await tempRepo(),
    limits,
    spending: { budget, priceOf: () => ({ input: 100, output: 1000 }) },
    threads: [
      thread("claude", { emit: [claudeResult()] }),
      { ...thread("codex", { emit: [codexTurn] }), model: "gpt-x" },
    ],
  });
  expect(states[1]).toEqual({ limit: 1, spent: 0, held: 0.7 });
  // Claude Code said $0.02. For Codex it is 100 tokens in and 5 out.
  expect(budget.state.spent).toBeCloseTo(0.02 + 0.01 + 0.005);
  expect(budget.state.held).toBeCloseTo(0);

  const cwd = await tempRepo();
  const poor = { budget: new Budget(0.01), priceOf: () => undefined };
  await expect(
    run({ cwd, limits, spending: poor, threads: [thread("claude", {})] }),
  ).rejects.toThrow("does not allow more");
  expect((await git(cwd, ["worktree", "list"])).trim().split("\n")).toHaveLength(1);
});
