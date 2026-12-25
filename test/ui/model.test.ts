import { expect, it } from "vitest";
import { parseDiff } from "../../ui/src/diff.js";
import {
  applyEntries,
  type HubEntry,
  NO_RUNS,
  type Runs,
  waitingForUser,
} from "../../ui/src/model.js";

let seq = 0;
const entry = (
  thread: string | null,
  type: string,
  data: unknown = {},
  runId = "r1",
): HubEntry => ({
  ...{ runId, seq: seq++, at: "2026-01-01T00:00:00Z", thread, type, data },
});
const started = (id: string) =>
  entry(id, "thread_started", {
    ...{ agent: "claude", label: "Claude Code", prompt: "Do it", worktree: { branch: "b" } },
  });
const usage = { inputTokens: 10, cachedInputTokens: 5, outputTokens: 1 };
const plan = { summary: "s", tasks: [] };
const result = { branch: "dx/r1/integration", commit: "abc", files: ["a"] };

const story = [
  entry("coordinator", "goal", { goal: "Build it" }),
  entry("coordinator", "tool", { type: "tool" }),
  entry("coordinator", "tool", { type: "tool" }),
  entry("coordinator", "plan_submitted", { number: 1, plan }),
  entry("coordinator", "plan_decided", { number: 1, decision: { type: "approve" } }),
  entry(null, "run_started", { baseCommit: "base" }),
  started("api"),
  started("docs"),
  entry("api", "message", { type: "message", text: "hi" }),
  entry("api", "thread_finished", { status: "completed", files: ["a"], usage, costUsd: 0.5 }),
  entry(null, "run_finished"),
  entry("api.review", "tool", { type: "tool", name: "Read", detail: "a" }),
  entry("api", "work_finished", {
    ...{ type: "work_finished", kind: "review", agent: "Codex", usage: null, costUsd: null },
  }),
  entry("api", "verdict", { type: "verdict", status: "merged", reason: "" }),
  entry(null, "merge_finished", { verdicts: [], extraWork: [], checked: true, result }),
  entry("coordinator", "message", { type: "message", text: "All done" }),
  entry("coordinator", "finished", { status: "done" }),
];

it("tells the whole story of a run from its log", () => {
  const run = applyEntries(NO_RUNS, story).byId.r1;
  expect(run).toMatchObject({
    ...{ goal: "Build it", status: "done", threadIds: ["api", "docs"] },
    threads: { api: { status: "merged", files: ["a"] }, docs: { status: "stopped" } },
    usage: {
      "Claude Code": { calls: 1, costUsd: 0.5, usage },
      Codex: { calls: 1, unreported: 1, costUsd: null },
    },
  });
  expect(run?.items.map(({ kind }) => kind)).toEqual([
    ...["tools", "plan", "threads", "result", "message"],
  ]);
  expect(run?.items[0]).toMatchObject({ count: 2 });
});

it("gives the same result however the entries are split into batches", () => {
  const oneByOne = story.reduce<Runs>((state, item) => applyEntries(state, [item]), NO_RUNS);
  expect(oneByOne).toEqual(applyEntries(NO_RUNS, story));
});

it("changes only what a batch is about, so other panels do not redraw", () => {
  const before = applyEntries(NO_RUNS, story.slice(0, 8));
  const copy = structuredClone(before);
  const after = applyEntries(before, [entry("api", "message", { type: "message", text: "x" })]);
  expect(after.byId.r1?.threads.docs).toBe(before.byId.r1?.threads.docs);
  expect(after.byId.r1?.threads.api).not.toBe(before.byId.r1?.threads.api);
  expect(before).toEqual(copy);
});

it("knows what waits for the user", () => {
  const kinds = (count: number) =>
    waitingForUser(applyEntries(NO_RUNS, story.slice(0, count))).map(({ kind }) => kind);
  expect(kinds(3)).toEqual([]);
  expect(kinds(4)).toEqual(["plan"]);
  expect(kinds(5)).toEqual([]);
  expect(kinds(story.length)).toEqual(["result"]);
  const accepted = [...story, entry(null, "accepted", { branch: "main" })];
  expect(waitingForUser(applyEntries(NO_RUNS, accepted))).toEqual([]);
});

it("reads git's diff format", () => {
  const text = `diff --git a/src/a b.ts b/src/a b.ts
index 1..2 100644
--- a/src/a b.ts
+++ b/src/a b.ts
@@ -3,3 +3,3 @@ function f() {
 same
--- looks like a header
+++ also does
 end
\\ No newline at end of file
diff --git a/new.png b/new.png
new file mode 100644
GIT binary patch
literal 3
`;
  expect(parseDiff(text)).toMatchObject([
    {
      ...{ path: "src/a b.ts", added: 1, removed: 1 },
      lines: [
        { kind: "hunk", text: "function f() {" },
        { kind: "context", number: 3 },
        { kind: "remove", text: "-- looks like a header", number: 4 },
        { kind: "add", text: "++ also does", number: 4 },
        { kind: "context", number: 5 },
      ],
    },
    { path: "new.png", note: "new, binary", lines: [] },
  ]);
});

it("keeps what an audit measured before and after the work", () => {
  const measured = (when: string, killed: number) =>
    entry("coordinator", "measured", { type: "measured", when, mutants: { killed } }, "a1");
  const story = [
    entry("coordinator", "goal", { goal: "Audit it", audit: true }, "a1"),
    measured("before", 1),
    entry("coordinator", "plan_submitted", { number: 1, plan }, "a1"),
    measured("after", 2),
  ];
  expect(applyEntries(NO_RUNS, story.slice(0, 1)).byId.a1?.status).toBe("measuring");
  expect(applyEntries(NO_RUNS, story).byId.a1).toMatchObject({
    audit: { before: { mutants: { killed: 1 } }, after: { mutants: { killed: 2 } } },
    items: [
      { kind: "measured", when: "before" },
      { kind: "plan" },
      { kind: "measured", when: "after" },
    ],
  });
});

it("shows the budget, and counts what both agents used when one took over", () => {
  const used = { usage, costUsd: 0.1 };
  const taken = { type: "switched", from: "Claude Code", to: "Codex", reason: "Limit" };
  const run = applyEntries(NO_RUNS, [
    entry("coordinator", "goal", { goal: "Build it", model: "a/one" }),
    entry("coordinator", "switched", { type: "switched", from: "a/one", to: "b/two", reason: "x" }),
    entry(null, "budget", { limit: 5, spent: 0, held: 3.5 }),
    started("api"),
    entry("api", "switched", { ...taken, used }),
    entry("api", "thread_finished", { status: "completed", files: [], usage, costUsd: null }),
    entry(null, "budget", { limit: 5, spent: 0.3, held: 0 }),
  ]).byId.r1;
  expect(run).toMatchObject({
    ...{ budget: { limit: 5, spent: 0.3, held: 0 }, model: "a/one, then b/two" },
    threads: { api: { agent: "Codex", status: "finished" } },
    usage: { "Claude Code": { calls: 1, costUsd: 0.1 }, Codex: { calls: 1 } },
  });
  expect(run?.items.map(({ kind }) => kind)).toContain("switched");
});
