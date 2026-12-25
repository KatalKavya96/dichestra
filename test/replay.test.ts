import { expect, it } from "vitest";
import { claudeCodeAdapter } from "../src/agents/claude-code.js";
import { codexAdapter } from "../src/agents/codex.js";
import { coordinate } from "../src/coordinator/coordinate.js";
import { git } from "../src/git.js";
import { openRun, replayPlan, replayReviews } from "../src/replay.js";
import { scriptedModel } from "./coordinator/helpers.js";
import { claudeResult, FAKE_AGENT, tempRepo } from "./helpers.js";

const plan = (title: string) => ({
  summary: title,
  tasks: [
    {
      ...{ id: "api", agent: "claude", title, owns: ["."], done_when: "It works" },
      goal: JSON.stringify({ write: { "a.txt": "wrong\n" }, emit: [claudeResult()] }),
    },
  ],
});

it("asks another model for the plan and another reviewer for a review, changing nothing", async () => {
  const repo = await tempRepo();
  const agents = {
    claude: { adapter: claudeCodeAdapter(FAKE_AGENT) },
    codex: { adapter: codexAdapter(FAKE_AGENT) },
  };
  const first = scriptedModel([[["submit_plan", plan("As one")]], "Done"]);
  await coordinate({
    ...{ cwd: repo, goal: "Add an API", model: first.model, agents, merge: true },
    limits: { timeoutMs: 10_000 },
    approve: async () => ({ type: "approve" }),
  });
  const state = () => git(repo, ["worktree", "list"]);
  const before = await state();
  // Later commits must not leak into the past.
  await git(repo, ["rm", "-q", "app.txt"]);
  await git(repo, ["commit", "-qm", "Remove it"]);

  const past = await openRun(repo);
  const other = scriptedModel([
    [["read_file", { path: "app.txt" }]],
    [["submit_plan", plan("Another way")]],
    "Done",
  ]);
  const replayed = await replayPlan({ repo, past, model: other.model, agents: ["claude"] });
  expect(replayed.before.plan?.summary).toBe("As one");
  expect(replayed.plan?.summary).toBe("Another way");
  expect(other.seen[0]).toEqual(first.seen[0]);
  expect(other.results(1)[0]?.content).toContain("one");

  const finding = {
    ...{ severity: "blocking", location: "a.txt:1", problem: "It is wrong", evidence: "Read it" },
  };
  const strict = scriptedModel([
    [["read_file", { path: "a.txt" }]],
    [["submit_review", { findings: [finding] }]],
    "Done",
  ]);
  const reviews = await replayReviews({
    ...{ repo, past, reviewer: { api: strict.model }, limits: { timeoutMs: 10_000 } },
  });
  expect(reviews).toEqual([
    {
      thread: "api",
      before: expect.objectContaining({ reviewer: "Codex", findings: [] }),
      now: { reviewer: "test/scripted", findings: [finding] },
    },
  ]);
  expect(strict.results(1)[0]?.content).toContain("wrong");
  expect((await state()).split("\n").length).toBe(before.split("\n").length);
  await expect(openRun(repo, "nothing")).rejects.toThrow("There is no run nothing");
});
