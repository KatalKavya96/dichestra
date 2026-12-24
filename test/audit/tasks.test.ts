import { describe, expect, it } from "vitest";
import type { Measurement, Survivor, UnsafeCode } from "../../src/audit/measure.js";
import { score } from "../../src/audit/numbers.js";
import { isTest, planAudit } from "../../src/audit/tasks.js";
import { checkPlan } from "../../src/coordinator/plan.js";

const survivor = (file: string, n: number): Survivor => ({
  ...{ name: `${file}_${n}`, file, line: n, reached: true, diff: `-old ${n}\n+new ${n}` },
});
const survivors = (file: string, count: number) =>
  Array.from({ length: count }, (_, n) => survivor(file, n));
const finding = (extra: Partial<UnsafeCode> = {}): UnsafeCode => ({
  ...{ rule: "B602", name: "shell", file: "src/files.py", line: 5, severity: "high" },
  ...{ confidence: "high", problem: "Uses a shell", code: "call(x, shell=True)", ...extra },
});
const measured = (missed: Survivor[], unsafe: UnsafeCode[] = []): Measurement => ({
  coverage: [],
  mutants: { total: 100, tested: 100, killed: 100 - missed.length, unclear: 0, survivors: missed },
  unsafe,
});
const FILES = ["src/pay.py", "src/files.py", "tests/unit/test_pay.py", "tests/unit/test_files.py"];

describe("the plan of an audit", () => {
  it("starts with unsafe code, then takes the files with the most gaps", () => {
    const missed = [
      ...survivors("src/a.py", 1),
      ...survivors("src/b.py", 9),
      ...survivors("src/c.py", 5),
      ...survivors("src/d.py", 3),
    ];
    const audited = planAudit(measured(missed, [finding()]), ["claude", "codex"], FILES);
    const tasks = audited?.plan.tasks ?? [];
    expect(tasks.map(({ id, agent }) => [id, agent])).toEqual([
      ["security", "claude"],
      ["tests-b", "codex"],
      ["tests-c", "claude"],
      ["tests-d", "codex"],
    ]);
    expect(tasks[1]?.owns).toEqual(["tests/unit/test_b_gaps.py"]);
    expect(checkPlan(audited?.plan as never)).not.toHaveProperty("problems");
  });

  it("gives files with the same name tasks and tests of their own", () => {
    const missed = [...survivors("src/a/api.py", 2), ...survivors("src/b/api.py", 1)];
    const tasks = planAudit(measured(missed), ["claude", "codex"], FILES)?.plan.tasks ?? [];
    expect(new Set(tasks.map(({ id }) => id)).size).toBe(2);
    expect(new Set(tasks.flatMap(({ owns }) => owns)).size).toBe(2);
  });

  it("keeps tests away from code that another task is about to change", () => {
    const missed = [...survivors("src/files.py", 2), ...survivors("src/pay.py", 1)];
    const audited = planAudit(measured(missed, [finding()]), ["claude"], [...FILES]);
    const more = planAudit(measured(missed, [finding()]), ["claude", "codex"], [...FILES]);
    expect(audited?.plan.tasks[1]?.goal).toContain("near line 5.");
    expect(more?.plan.tasks[2]?.goal).not.toContain("near line");
  });

  it("has nothing to do for trifles", () => {
    const trifles = [finding({ severity: "low" }), finding({ confidence: "low" })];
    expect(planAudit(measured([], trifles), ["claude"], FILES)).toBeUndefined();
  });

  it("shows an agent only some of many gaps, and says that there are more", () => {
    const goal = planAudit(measured(survivors("src/a.py", 60)), ["claude"], FILES)?.plan.tasks[0];
    expect(goal?.goal.match(/^\+new/gm)).toHaveLength(25);
    expect(goal?.goal).toContain("There are 35 more");
  });
});

it("knows a test when it sees one", () => {
  for (const file of ["tests/data/x.py", "src/test_a.py", "a_test.py", "conftest.py"]) {
    expect(isTest(file), file).toBe(true);
  }
  for (const file of ["src/testing.py", "src/contest.py", "latest.py"]) {
    expect(isTest(file), file).toBe(false);
  }
});

it("does not round up to everything", () => {
  const { mutants } = measured(survivors("a.py", 1));
  expect(score({ ...mutants, tested: 1000, killed: 999 })).toContain("99%");
});
