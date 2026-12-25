import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import { git } from "../../src/git.js";
import { Pipeline, type PipelineOptions } from "../../src/pipeline/pipeline.js";
import type { Reviewer } from "../../src/pipeline/review.js";
import { run, startRun, type ThreadSpec } from "../../src/run.js";
import { excludeStateDir } from "../../src/worktree.js";
import { scriptedModel } from "../coordinator/helpers.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempRepo } from "../helpers.js";

const limits = { timeoutMs: 10_000 };
const adapters = { claude: claudeCodeAdapter(FAKE_AGENT), codex: codexAdapter(FAKE_AGENT) };
const agents = Object.values(adapters).map((adapter) => ({ adapter }));

/** The check fails while any text file contains BUG. */
const noBugs = { check: "! grep BUG *.txt", runOnHost: true };
const finding = (severity: string) => ({
  severity,
  location: "a.txt:1",
  problem: "Off by one",
  evidence: "Input 0 gives 1",
});
const submits = (...severities: string[]) => ({
  mcp: [["submit_review", { findings: severities.map(finding) }]],
});

async function mergeRun(
  scripts: { claude?: object; codex?: object },
  config: object | null = noBugs,
  reviewer?: Reviewer,
  options: Partial<PipelineOptions> = {},
  spec: Partial<ThreadSpec> = {},
) {
  const repo = await tempRepo();
  if (config) {
    await writeFile(path.join(repo, "dichestra.json"), JSON.stringify(config));
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-qm", "check"]);
  }
  const baseCommit = (await git(repo, ["rev-parse", "HEAD"])).trim();
  await excludeStateDir(repo);
  const session = startRun(repo);
  const pipeline = await Pipeline.open({
    ...{ repo, baseCommit, session, agents, limits, reviewer, ...options },
  });
  const threads = (["claude", "codex"] as const).flatMap((id) => {
    const script = scripts[id];
    if (!script) return [];
    const emit = [id === "claude" ? claudeResult() : codexTurn];
    return [{ id, adapter: adapters[id], prompt: JSON.stringify({ emit, ...script }), ...spec }];
  });
  const report = await run({ cwd: repo, threads, limits, session, note: pipeline.promptNote });
  const merge = await pipeline.merge(threads, report);
  const read = (file: string) => git(repo, ["show", `${merge.result?.branch}:${file}`]);
  return { repo, baseCommit, merge, read };
}

it("merges both changes onto a branch of their own", async () => {
  const { repo, baseCommit, merge, read } = await mergeRun({
    claude: { write: { "a.txt": "a\n" }, commit: true },
    codex: { write: { "b.txt": "b\n" } },
  });
  expect(merge.verdicts.map((v) => v.status)).toEqual(["merged", "merged"]);
  expect(merge.result?.files).toEqual(["a.txt", "b.txt"]);
  expect(await read("a.txt")).toBe("a\n");
  // One commit per task, by the user, whether or not the agent committed.
  const log = await git(repo, ["log", "--format=%an", `${baseCommit}..${merge.result?.branch}`]);
  expect(log).toBe("test\ntest\n");
  // The user's branch did not move, and our own checkouts are gone.
  expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(baseCommit);
  expect((await git(repo, ["worktree", "list"])).trim().split("\n")).toHaveLength(3);
  // Each was reviewed by the other vendor.
  expect(merge.extraWork.map(({ thread, kind, agent }) => [thread, kind, agent]).sort()).toEqual([
    ["claude", "review", "Codex"],
    ["codex", "review", "Claude Code"],
  ]);
});

it("catches a planted bug in review, and merges only the fixed version", async () => {
  const { merge, read } = await mergeRun({
    claude: {
      write: { "a.txt": "wrong\n" },
      review: submits("blocking"),
      fix: { write: { "a.txt": "right\n" } },
      rereview: submits("minor"),
    },
  });
  expect(merge.verdicts).toMatchObject([{ status: "merged", findings: [{ severity: "minor" }] }]);
  expect(await read("a.txt")).toBe("right\n");
  expect(merge.extraWork.map(({ kind }) => kind)).toEqual(["review", "fix", "review"]);
});

it("sends a failing check back to the author before asking for a review", async () => {
  const { merge, read } = await mergeRun({
    codex: { write: { "a.txt": "BUG\n" }, fix: { write: { "a.txt": "ok\n" } } },
  });
  expect(merge.verdicts).toMatchObject([{ status: "merged" }]);
  expect(await read("a.txt")).toBe("ok\n");
  expect(merge.extraWork.map(({ kind }) => kind)).toEqual(["fix", "review"]);
});

it("leaves out work that stays bad and still merges the rest", async () => {
  const { merge } = await mergeRun({
    claude: {
      write: { "a.txt": "a\n" },
      review: submits("blocking"),
      rereview: submits("blocking"),
    },
    codex: { write: { "b.txt": "b\n" } },
  });
  expect(merge.verdicts).toMatchObject([
    { status: "rejected", reason: expect.stringContaining("after 2 attempts") },
    { status: "merged" },
  ]);
  expect(merge.result?.files).toEqual(["b.txt"]);
});

it("does not take silence for approval", async () => {
  const { merge } = await mergeRun({
    claude: { write: { "a.txt": "a\n" }, review: { mcp: [] } },
    codex: { write: { "b.txt": "b\n" }, review: { mcp: [], stderr: "Not logged in", exit: 1 } },
  });
  expect(merge.verdicts.map((v) => v.reason)).toEqual([
    "Codex did not deliver a review: it submitted nothing",
    expect.stringContaining("Claude Code did not deliver a review"),
  ]);
  expect(merge.result).toBeUndefined();
});

it("lets a model without a program of its own review, and hides secrets from it", async () => {
  const key = `sk-${"a".repeat(30)}`;
  const { model, seen, results } = scriptedModel([
    [["read_file", { path: "a.txt" }]],
    [["submit_review", { findings: [finding("blocking")] }]],
    "Submitted",
    [["submit_review", { findings: [] }]],
    "Submitted",
  ]);
  const { merge, read } = await mergeRun(
    { claude: { write: { "a.txt": `${key}\n` }, fix: { write: { "a.txt": "right\n" } } } },
    noBugs,
    { api: model },
  );
  expect(merge.verdicts).toMatchObject([{ status: "merged" }]);
  expect(await read("a.txt")).toBe("right\n");
  // It saw the change itself, and not only the patch.
  expect(results(1)).toEqual([{ content: "«redacted»\n", isError: false }]);
  expect(JSON.stringify(seen)).not.toContain(key);
  expect(merge.extraWork).toMatchObject([
    { kind: "review", agent: "test/scripted", usage: { inputTokens: 30 }, costUsd: null },
    { kind: "fix", agent: "Claude Code" },
    { kind: "review", agent: "test/scripted" },
  ]);
});

it("rejects the work when a model fails to review it, or an agent would review its own", async () => {
  const work = { claude: { write: { "a.txt": "a\n" } } };
  const silent = { api: scriptedModel(["Looks good to me"]).model };
  expect((await mergeRun(work, null, silent)).merge.verdicts).toMatchObject([
    { status: "rejected", reason: expect.stringContaining("submitted nothing") },
  ]);
  const itself = await mergeRun(work, null, { adapter: adapters.claude });
  expect(itself.merge.extraWork).toMatchObject([{ kind: "review", agent: "Codex" }]);
});

it("lets an agent resolve a conflict, and has the result reviewed", async () => {
  const { merge, read } = await mergeRun({
    claude: { write: { "app.txt": "claude\n" } },
    codex: { write: { "app.txt": "codex\n" }, adapt: { write: { "app.txt": "both\n" } } },
  });
  expect(merge.verdicts).toMatchObject([
    { status: "merged" },
    { status: "merged", adaptedBy: "Claude Code" },
  ]);
  expect(await read("app.txt")).toBe("both\n");
  expect(merge.extraWork.slice(-2).map(({ kind, agent }) => [kind, agent])).toEqual([
    ["adapt", "Claude Code"],
    ["review", "Codex"],
  ]);
});

it("keeps what was merged before when a conflict is not resolved", async () => {
  const { merge, read } = await mergeRun({
    claude: { write: { "app.txt": "claude\n" } },
    codex: { write: { "app.txt": "codex\n" } },
  });
  expect(merge.verdicts).toMatchObject([
    { status: "merged" },
    { status: "rejected", reason: "Merge conflict left in app.txt" },
  ]);
  expect(await read("app.txt")).toBe("claude\n");
});

it("catches changes that pass alone but fail together", async () => {
  const check = "test ! -e a.txt || test ! -e b.txt || test -e glue.txt";
  const { merge } = await mergeRun(
    {
      claude: { write: { "a.txt": "a\n" } },
      codex: { write: { "b.txt": "b\n" }, adapt: { write: { "glue.txt": "g\n" } } },
    },
    { check, runOnHost: true },
  );
  expect(merge.verdicts[1]).toMatchObject({ status: "merged", adaptedBy: "Claude Code" });
  expect(merge.result?.files).toEqual(["a.txt", "b.txt", "glue.txt"]);
});

it("judges by the check of the base commit, not one an agent wrote", async () => {
  const weak = JSON.stringify({ check: "true", runOnHost: true });
  const { merge } = await mergeRun({
    claude: { write: { "dichestra.json": weak, "a.txt": "BUG\n" } },
  });
  expect(merge.verdicts).toMatchObject([{ status: "rejected" }]);
});

it("does not count an agent that changed nothing as a failure", async () => {
  const { merge } = await mergeRun({ claude: {} });
  expect(merge.verdicts).toMatchObject([{ status: "unchanged" }]);
  expect(merge.extraWork).toEqual([]);
});

it("does not merge the work of an agent that failed", async () => {
  const { merge } = await mergeRun({
    claude: { write: { "a.txt": "half\n" }, emit: [], stderr: "crashed", exit: 1 },
  });
  expect(merge.verdicts).toMatchObject([{ status: "rejected" }]);
  expect(merge.extraWork).toEqual([]);
});

it("still reviews when the project has no check, and says so", async () => {
  const { merge } = await mergeRun({ claude: { write: { "a.txt": "a\n" } } }, null);
  expect(merge).toMatchObject({ checked: false, verdicts: [{ status: "merged" }] });
});

it("stops before any agent runs when the check already fails", async () => {
  const config = { check: "echo broken; false", runOnHost: true };
  await expect(mergeRun({ claude: {} }, config)).rejects.toThrow(/already fails[\s\S]*broken/);
});

it("asks the backup when a reviewer fails", async () => {
  const broken = { api: { ...scriptedModel([]).model, id: "own/broken" } };
  const approves = scriptedModel([[["submit_review", { findings: [] }]], "Fine"]);
  const { merge } = await mergeRun({ claude: { write: { "a.txt": "a\n" } } }, noBugs, broken, {
    backupReviewer: { api: approves.model },
  });
  expect(merge.verdicts).toMatchObject([{ status: "merged" }]);
  expect(merge.extraWork).toMatchObject([{ kind: "review", agent: "test/scripted" }]);
});

it("lets the usual model correct what a cheaper one got wrong", async () => {
  const fixer = { adapter: adapters.claude, model: "big" };
  const { repo, merge } = await mergeRun(
    { claude: { write: { "a.txt": "BUG\n" }, fix: { write: { "a.txt": "ok\n" }, args: true } } },
    noBugs,
    undefined,
    {},
    { model: "small", fixer },
  );
  expect(merge.verdicts).toMatchObject([{ status: "merged" }]);
  const show = `${merge.result?.branch}:args.json`;
  expect(JSON.parse(await git(repo, ["show", show])).join(" ")).toContain("--model big");
});
