import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import { addTask, type Evals, loadEvals } from "../../src/eval/config.js";
import { type EvalEvent, type EvalOptions, evaluate } from "../../src/eval/eval.js";
import { loadSkills, skillLines } from "../../src/eval/skills.js";
import { git } from "../../src/git.js";
import type { ModelAdapter } from "../../src/models/types.js";
import { ProviderStore } from "../../src/team/provider-store.js";
import { Team } from "../../src/team/team.js";
import { excludeStateDir } from "../../src/worktree.js";
import { scriptedModel } from "../coordinator/helpers.js";
import { FAKE_AGENT, tempDir } from "../helpers.js";
import { projectWithHistory, prompt } from "./helpers.js";

const right = { write: { "greet.txt": "hello from an agent\n" } };
const wrong = { write: { "greet.txt": "good day\n" } };
const alone = {
  claude: { agents: { claude: {} } },
  codex: { agents: { codex: { model: "gpt-5" } } },
};

async function start(
  repo: string,
  evals: Partial<Evals> & Pick<Evals, "tasks">,
  options: Partial<EvalOptions> = {},
  models: Record<string, ModelAdapter> = {},
) {
  await excludeStateDir(repo);
  const directory = await tempDir();
  const price = { input: 1, output: 10 };
  await writeFile(
    path.join(directory, "prices.json"),
    JSON.stringify({ "own/judge": price, "own/planner": price }),
  );
  const team = await Team.open(repo, {
    adapters: { claude: claudeCodeAdapter(FAKE_AGENT), codex: codexAdapter(FAKE_AGENT) },
    providers: await ProviderStore.open({ directory, env: {} }),
    createModel: (name) => models[name],
  });
  const events: EvalEvent[] = [];
  const result = await evaluate({
    ...{ cwd: repo, team, limits: { timeoutMs: 10_000 } },
    evals: { budgetUsd: 10, repeat: 1, lineups: alone, ...evals },
    approve: async () => true,
    onEvent: (event) => events.push(event),
    ...options,
  });
  const find = <T extends EvalEvent["type"]>(type: T) =>
    events.filter((event): event is Extract<EvalEvent, { type: T }> => event.type === type);
  return { result, find };
}

const task = (commit: string, text: string) => ({
  ...{ id: "greeting", type: "bug" as const, commit, prompt: text },
  tests: ["test/greet.test.sh"],
});

it("makes a task from a commit, without its number or who made it", async () => {
  const { repo, solution } = await projectWithHistory(
    "Fix the greeting (#12)\n\nIt lacks an l.\n\nCo-authored-by: A <a@example.com>",
  );
  expect(await addTask(repo, solution)).toEqual({
    ...{ id: "fix-the-greeting", type: "bug", commit: solution },
    prompt: "Fix the greeting\n\nIt lacks an l.",
    tests: ["test/greet.test.sh"],
  });
  await addTask(repo, solution);
  const ids = (await loadEvals(repo))?.tasks.map(({ id }) => id);
  expect(ids).toEqual(["fix-the-greeting", `fix-the-greeting-${solution.slice(0, 6)}`]);
  await expect(addTask(repo, "HEAD")).rejects.toThrow("changed no tests");
});

it("takes the title of a merged pull request as the prompt", async () => {
  const { repo, write, commit } = await projectWithHistory();
  await git(repo, ["switch", "-qc", "farewell"]);
  await write({ "bye.txt": "bye\n", "test/bye.test.sh": "test -f bye.txt\n" });
  await commit("wip");
  await git(repo, ["switch", "-q", "main"]);
  const message = "Merge pull request #7 from someone/farewell\n\nSay goodbye";
  await git(repo, ["merge", "-q", "--no-ff", "-m", message, "farewell"]);
  expect(await addTask(repo, "HEAD")).toMatchObject({ id: "say-goodbye", prompt: "Say goodbye" });
});

it("lets the tests of the real commit decide, whatever the agent does to them", async () => {
  const { repo, solution } = await projectWithHistory();
  const cheat = {
    write: { ...wrong.write, "test/greet.test.sh": "true\n", "test/old.test.sh": "true\n" },
  };
  const { result, find } = await start(repo, { tasks: [task(solution, prompt(right, cheat))] });
  expect(find("task_checked")).toEqual([{ type: "task_checked", task: "greeting" }]);
  expect(result.cells).toMatchObject([
    { lineup: "claude", result: "passed", usd: 0.02 },
    { lineup: "codex", result: "failed" },
  ]);
  expect(result.rows).toMatchObject([
    { lineup: "claude", passed: 1, tried: 1, byType: { bug: { passed: 1, tried: 1 } } },
    { lineup: "codex", passed: 0, tried: 1, usdPerSolved: null },
  ]);
  // One task proves nothing.
  expect(result.text).toContain("That can be luck.");
  // Nothing of it is left in the project, except for the records.
  expect((await git(repo, ["worktree", "list"])).trim().split("\n")).toHaveLength(1);
  expect((await git(repo, ["branch"])).trim()).toBe("* main");
  expect(await git(repo, ["status", "--porcelain"])).toBe("");
  const patch = path.join(path.dirname(result.logFile), "attempts/greeting.claude.1/work.patch");
  expect(await readFile(patch, "utf8")).toContain("+hello from an agent");
});

it("gives an agent no way to find the solution in git", async () => {
  const { repo, solution } = await projectWithHistory();
  const search = { ...right, git: ["log", "--all", "--reflog", "-p"] };
  const { result } = await start(repo, {
    tasks: [task(solution, prompt(search, { ...right, git: ["cat-file", "-e", solution] }))],
  });
  // The second one's git fails, because the commit is not there, and the stand-in with it.
  expect(result.cells).toMatchObject([
    { lineup: "claude", result: "passed" },
    { lineup: "codex", result: "broken" },
  ]);
  const dir = path.join(path.dirname(result.logFile), "attempts/greeting.claude.1");
  const seen = await readFile(path.join(dir, "work.patch"), "utf8");
  expect(seen).toContain("Set up the check");
  expect(seen).not.toContain("the real solution");
  expect(seen).not.toContain(repo);
});

it("leaves out tasks that decide nothing, before anything costs money", async () => {
  const { repo, solution, write, commit } = await projectWithHistory();
  await write({ "greet.txt": "hello again\n", "test/again.test.sh": "test -f greet.txt\n" });
  const easy = await commit("Say it again");
  await write({ "greet.txt": "hello!\n", "test/broken.test.sh": "false\n" });
  const broken = await commit("Break the tests");
  const text = prompt(right, right);
  const { result, find } = await start(
    repo,
    {
      tasks: [
        { ...task(easy, text), id: "easy", tests: ["test/again.test.sh"] },
        { ...task(broken, text), id: "broken", tests: ["test/broken.test.sh"] },
        task(solution, text),
      ],
    },
    { approve: async ({ tasks }) => tasks.length !== 1 },
  );
  expect(find("task_checked").map(({ problem }) => problem?.slice(0, 32))).toEqual([
    "Its tests already pass before th",
    "Its tests fail even with the rea",
    undefined,
  ]);
  expect(result).toMatchObject({ cancelled: true, cells: [], spent: 0 });
});

it("does not count what could not work, and shares the money equally", async () => {
  const { repo, solution } = await projectWithHistory();
  const text = prompt(right, { emit: [], stderr: "Not signed in", exit: 1 });
  const { result, find } = await start(repo, {
    ...{ tasks: [task(solution, text)], repeat: 2, budgetUsd: 4 },
  });
  expect(result.rows).toMatchObject([
    { lineup: "claude", passed: 2, tried: 2, broken: 0 },
    { lineup: "codex", passed: 0, tried: 0, broken: 2 },
  ]);
  expect(find("cell_finished").at(-1)?.reason).toContain("Not signed in");
  const log = await readFile(result.logFile, "utf8");
  expect(log).toContain('"limit":4,"spent":0,"held":1}');
  const poor = { tasks: [task(solution, text)], budgetUsd: 0.1 };
  expect((await start(repo, poor)).result.error).toContain("too little for 2 attempts. Raise");
});

it("compares a team with one agent, and asks a judge only about work that passes", async () => {
  const { repo, solution } = await projectWithHistory();
  const goal = prompt(right, right);
  const planned = {
    summary: "One",
    tasks: [
      {
        ...{
          id: "greet",
          agent: "codex",
          title: "Greet",
          owns: ["greet.txt"],
          done_when: "It does",
        },
        goal: prompt(right, { write: { "greet.txt": "hello from the team\n" } }),
      },
    ],
  };
  const planner = scriptedModel([[["submit_plan", planned]], "Done"]);
  // It always prefers what it sees first, so its answer is worth nothing.
  const biased = scriptedModel(
    Array.from({ length: 4 }, () => [
      ["submit_verdict", { better: "first", reason: "I like it" }],
    ]) as [string, unknown][][],
  );
  const { result, find } = await start(
    repo,
    {
      tasks: [task(solution, goal)],
      judge: "own/judge",
      lineups: {
        claude: { agents: { claude: {} } },
        team: { planner: "own/planner", agents: { claude: {}, codex: { model: "gpt-5" } } },
      },
    },
    { parallel: 2 },
    {
      "own/planner": { ...planner.model, id: "own/planner" },
      "own/judge": { ...biased.model, id: "own/judge" },
    },
  );
  expect(result.cells.map(({ result }) => result)).toEqual(["passed", "passed"]);
  expect(find("judged")).toMatchObject([{ winner: null, reasons: ["I like it", "I like it"] }]);
  const asked = JSON.stringify(biased.seen);
  expect(asked).toContain("hello from the team");
  expect(asked).not.toMatch(/Claude Code|Codex|"team"/);
});

it("remembers who is good at what, for the coordinator", async () => {
  const { repo, solution } = await projectWithHistory();
  await start(repo, { tasks: [task(solution, prompt(right, wrong))] });
  const skills = await loadSkills(repo);
  const agent = { adapter: claudeCodeAdapter() };
  const codex = { adapter: codexAdapter(), model: "gpt-5" };
  expect(skillLines(skills, { claude: agent, codex })).toEqual([
    "- claude: bug 1 of 1",
    "- codex: bug 0 of 1",
  ]);
  // It says nothing about another model.
  expect(skillLines(skills, { claude: { ...agent, model: "haiku" } })).toEqual([]);
  expect(existsSync(path.join(repo, ".dichestra/skills.json"))).toBe(true);
});
