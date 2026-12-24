import { expect, it } from "vitest";
import { checkPlan, type PlannedTask } from "../../src/coordinator/plan.js";
import { filesOutside, normalizePath } from "../../src/ownership.js";

const task = (id: string, owns: string[], agent = "claude"): PlannedTask => ({
  id,
  agent,
  owns,
  title: id,
  goal: "Do it",
  done_when: "Tests pass",
});
const problems = (...tasks: PlannedTask[]) => {
  const result = checkPlan({ summary: "x", tasks });
  return "problems" in result ? result.problems : [];
};

it("accepts separate paths and cleans them up", () => {
  const result = checkPlan({
    summary: "x",
    tasks: [task("api", ["./src/api/"]), task("ui", ["src/api-client.ts"], "codex")],
  });
  expect(result).toMatchObject({
    plan: { tasks: [{ owns: ["src/api"] }, { owns: ["src/api-client.ts"] }] },
  });
});

it("rejects two owners for one path, also when one contains the other", () => {
  expect(problems(task("a", ["src"]), task("b", ["src/api"]))).toEqual([
    "a and b both own src/api",
  ]);
  expect(problems(task("a", ["x.ts"]), task("b", ["."]))).toEqual(["a and b both own x.ts"]);
});

it("rejects paths that leave the repository, and patterns", () => {
  expect(["../x", "/etc", "src/*.ts"].map(normalizePath)).toEqual([null, null, null]);
  expect(problems(task("a", ["../x"]))).toHaveLength(1);
});

it("rejects repeated names and too many tasks for one agent", () => {
  expect(problems(task("a", ["1"]), task("a", ["2"]))).toEqual(["Two tasks are named a"]);
  expect(problems(task("a", ["1"]), task("b", ["2"]), task("c", ["3"]))).toEqual([
    "claude has more than 2 tasks",
  ]);
});

it("finds changes outside the owned paths", () => {
  expect(
    filesOutside(["src/api", "README.md"], ["src/api/a.ts", "src/apis.ts", "README.md"]),
  ).toEqual(["src/apis.ts"]);
});
