import { describe, expect, it } from "vitest";
import { boardOf } from "../../ui/src/board.js";
import { applyEntries, type HubEntry, NO_RUNS } from "../../ui/src/model.js";

const TASKS = ["api", "docs"].map((id) => ({ id, agent: "claude", title: `Task ${id}` }));

function board(...entries: [thread: string | null, type: string, data?: object][]) {
  const log = entries.map(([thread, type, data], seq) => {
    const at = new Date(seq).toISOString();
    return { runId: "r", seq, at, thread, type, data: { type, ...data } } as unknown as HubEntry;
  });
  const run = applyEntries(NO_RUNS, log).byId.r;
  if (!run) throw new Error("There is no run");
  const filled = Object.entries(boardOf(run)).filter(([, cards]) => cards.length > 0);
  return Object.fromEntries(filled.map(([column, cards]) => [column, cards.map(({ id }) => id)]));
}

const goal: [string, string, object] = ["coordinator", "goal", { goal: "g" }];
const plan = (number: number, tasks: object[]): [string, string, object] => [
  ...(["coordinator", "plan_submitted"] as const),
  { number, plan: { summary: "", tasks } },
];
const decided = (number: number, type: string): [string, string, object] => [
  ...(["coordinator", "plan_decided"] as const),
  { number, decision: { type } },
];
const started = (id: string): [string, string, object] => [
  ...([id, "thread_started"] as const),
  { agent: "claude", prompt: "p", worktree: { branch: "b" } },
];
const finished = (id: string): [string, string, object] => [
  ...([id, "thread_finished"] as const),
  { status: "completed", files: [], usage: null, costUsd: null },
];

describe("the task board", () => {
  it("shows the tasks of the newest plan until it is turned down", () => {
    expect(board(goal, plan(1, TASKS))).toEqual({ planned: ["api", "docs"] });
    expect(board(goal, plan(1, TASKS), decided(1, "change"))).toEqual({});
    expect(board(goal, plan(1, TASKS), decided(1, "change"), plan(2, TASKS.slice(1)))).toEqual({
      planned: ["docs"],
    });
  });

  it("moves a task as its status changes", () => {
    const run = [goal, plan(1, TASKS), decided(1, "approve"), started("api"), started("docs")];
    expect(board(...run)).toEqual({ working: ["api", "docs"] });
    expect(board(...run, finished("api"))).toEqual({ working: ["docs"], review: ["api"] });
    const verdict: [string, string, object] = ["api", "verdict", { status: "merged", reason: "" }];
    expect(board(...run, finished("api"), verdict)).toEqual({ working: ["docs"], ready: ["api"] });
  });

  it("does not call work ready that nobody reviewed", () => {
    expect(board(started("api"), finished("api"), [null, "run_finished"])).toEqual({
      out: ["api"],
    });
  });
});
