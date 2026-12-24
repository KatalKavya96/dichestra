import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import {
  type CoordinateOptions,
  coordinate,
  type PlanDecision,
} from "../../src/coordinator/coordinate.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempRepo } from "../helpers.js";
import { scriptedModel } from "./helpers.js";

const task = (id: string, agent: string, owns: string[], script: object) => ({
  id,
  agent,
  owns,
  title: `The ${id} part`,
  goal: JSON.stringify(script),
  done_when: "It works",
});
const plan = {
  summary: "Split in two",
  tasks: [
    task("api", "claude", ["api.txt"], {
      write: { "api.txt": "a\n", "app.txt": "oops\n" },
      env: true,
      emit: [claudeResult({ result: "Built the API" })],
    }),
    task("docs", "codex", ["docs.txt"], { write: { "docs.txt": "d\n" }, emit: [codexTurn] }),
  ],
};

async function start(
  model: CoordinateOptions["model"],
  decisions: PlanDecision[] = [{ type: "approve" }],
  merge = false,
) {
  const approve = vi.fn(async () => decisions.shift() ?? { type: "cancel" as const });
  const result = await coordinate({
    cwd: await tempRepo(),
    goal: "Add an API",
    model,
    agents: {
      claude: { adapter: claudeCodeAdapter(FAKE_AGENT) },
      codex: { adapter: codexAdapter(FAKE_AGENT) },
    },
    limits: { timeoutMs: 10_000 },
    approve,
    merge,
  });
  return { result, approve };
}

it("plans, runs the agents and sums up", async () => {
  vi.stubEnv("DICHESTRA_API_KEY", "coordinator-only");
  const { model, results } = scriptedModel([
    [["read_file", { path: "app.txt" }]],
    [["submit_plan", plan]],
    "Both parts are done.",
  ]);
  const { result } = await start(model);
  vi.unstubAllEnvs();

  expect(result).toMatchObject({ text: "Both parts are done.", cancelled: false });
  expect(result.usage.inputTokens).toBe(30);
  expect(result.report?.threads).toMatchObject([
    { id: "api", status: "completed", outsideOwnership: ["app.txt", "env.json"] },
    { id: "docs", status: "completed", outsideOwnership: [] },
  ]);
  // The coordinator is told what happened, including what went wrong.
  expect(JSON.parse(results(2)[0]?.content ?? "")).toMatchObject({
    tasks: [
      { id: "api", report: "Built the API", changed_outside_its_paths: ["app.txt", "env.json"] },
      { id: "docs" },
    ],
  });
  // One log tells the whole story, in order.
  const log = (await readFile(result.logFile, "utf8")).trim().split("\n");
  const types = log.map((line) => JSON.parse(line).type);
  expect(types.indexOf("plan_decided")).toBeLessThan(types.indexOf("run_started"));
  expect(types.at(-1)).toBe("finished");
  const env = path.join(result.report?.threads[0]?.worktree.path ?? "", "env.json");
  expect(await readFile(env, "utf8")).not.toContain("coordinator-only");
});

it("starts nothing until the plan is approved, and passes on requested changes", async () => {
  const { model, results } = scriptedModel([
    [["submit_plan", plan]],
    [["submit_plan", { ...plan, tasks: plan.tasks.slice(0, 1) }]],
  ]);
  const { result, approve } = await start(model, [
    { type: "change", feedback: "Skip the docs" },
    { type: "cancel" },
  ]);
  expect(results(1)[0]?.content).toContain("Skip the docs");
  expect(approve).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ cancelled: true });
  expect(result.report).toBeUndefined();
});

it("sends a bad plan back without bothering the user", async () => {
  const overlapping = {
    ...plan,
    tasks: plan.tasks.map((item) => ({ ...item, owns: ["src"] })),
  };
  const { model, results } = scriptedModel([[["submit_plan", overlapping]], "I give up"]);
  const { approve } = await start(model);
  expect(results(1)[0]?.content).toContain("both own src");
  expect(approve).not.toHaveBeenCalled();
});

it("runs the agents only once", async () => {
  const { model, results } = scriptedModel([
    [["submit_plan", plan]],
    [["submit_plan", plan]],
    "Done",
  ]);
  const { approve } = await start(model, [{ type: "approve" }, { type: "approve" }]);
  expect(results(2)[0]).toMatchObject({ isError: true });
  expect(approve).toHaveBeenCalledTimes(1);
});

it("keeps the agents' work when the coordinator fails afterwards", async () => {
  const { result } = await start(scriptedModel([[["submit_plan", plan]]]).model);
  expect(result.error).toContain("ran out of replies");
  expect(result.report?.threads).toHaveLength(2);
});

it("answers a question without starting agents", async () => {
  const { result, approve } = await start(scriptedModel(["It uses Express."]).model);
  expect(result).toMatchObject({ text: "It uses Express.", cancelled: false });
  expect(approve).not.toHaveBeenCalled();
});

it("tells the coordinator what was merged and what was not", async () => {
  const bad = task("docs", "codex", ["docs.txt"], {
    write: { "docs.txt": "d\n" },
    emit: [codexTurn],
    review: { mcp: [] },
  });
  const { model, results } = scriptedModel([
    [["submit_plan", { ...plan, tasks: [plan.tasks[0], bad] }]],
    "Only the API is ready.",
  ]);
  const { result } = await start(model, undefined, true);
  expect(result.merge?.verdicts.map(({ status }) => status)).toEqual(["merged", "rejected"]);
  expect(JSON.parse(results(1)[0]?.content ?? "").merge).toMatchObject({
    checked_by_running_the_project_check: false,
    tasks: [
      { id: "api", status: "merged" },
      { id: "docs", status: "rejected", reason: expect.stringContaining("did not deliver") },
    ],
  });
});
