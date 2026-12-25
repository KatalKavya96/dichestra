import { expect, it } from "vitest";
import type { HubEntry } from "../../ui/src/model.js";
import {
  buildTrace,
  duration,
  type Span,
  timeAxis,
  timeWaited,
  visibleRows,
} from "../../ui/src/trace.js";

const START = Date.parse("2026-01-01T00:00:00Z");
/** Entries as [second, thread, type, data]. */
const log = (...lines: [number, string | null, string, object?][]): HubEntry[] =>
  lines.map(([second, thread, type, data = {}], seq) => ({
    ...{ runId: "r1", seq, at: new Date(START + second * 1000).toISOString() },
    ...{ thread, type, data },
  }));

const HOUR = 3600;
const story = log(
  [0, "coordinator", "goal", { goal: "Build it" }],
  [0, "coordinator", "instructions"],
  [4, "coordinator", "model_call", { durationMs: 3000, stop: "tool_calls" }],
  [4, "coordinator", "tool", { id: "a", name: "read_file", detail: "x" }],
  [5, "coordinator", "tool_result", { id: "a", ok: false }],
  [10, "coordinator", "plan_submitted", { number: 1 }],
  [10 + HOUR, "coordinator", "plan_decided", { number: 1 }],
  [10 + HOUR, "api", "thread_started", { label: "Claude Code", title: "Add it" }],
  [11 + HOUR, "api", "tool", { id: "a", name: "Read", detail: "y" }],
  [12 + HOUR, "api", "tool", { id: "b", name: "Bash", detail: "sleep" }],
  [13 + HOUR, "api", "tool_result", { id: "a", ok: true }],
  [20 + HOUR, "api", "thread_finished", { status: "completed" }],
  [25 + HOUR, "api", "check", { ok: true, command: "npm test", durationMs: 4000 }],
  [25 + HOUR, "api", "work_started", { kind: "review", agent: "Codex" }],
  [26 + HOUR, "api.review", "tool", { id: "a", name: "shell", detail: "cat" }],
  [27 + HOUR, "api.review", "tool_result", { id: "a", ok: true }],
  [28 + HOUR, "api", "work_finished", { kind: "review", status: "completed" }],
  [28 + HOUR, "api", "review", { findings: [] }],
  [30 + HOUR, "api", "verdict", { status: "merged" }],
  [40 + HOUR, "coordinator", "finished", { status: "done" }],
  [90 + HOUR, null, "accepted"],
);

const outline = (spans: Span[]) =>
  visibleRows(spans, new Set()).map(({ span, depth }) => {
    const from = (span.start - START) / 1000;
    const to = span.end === null ? "?" : (span.end - START) / 1000;
    return `${"  ".repeat(depth)}${span.name} ${from}-${to}${span.failed ? " failed" : ""}`;
  });

it("puts every step inside the one it belongs to, with the time it took", () => {
  const trace = buildTrace(story);
  expect(outline(trace.spans)).toEqual([
    "Coordinator 0-3640",
    "  Model call 1-4",
    "  read_file 4-5 failed",
    "  Waiting for you 10-3610",
    "Add it 3610-3630",
    "  Work 3610-3620",
    "    Read 3611-3613",
    // It was still going when the agent ended.
    "    Bash 3612-3620",
    "  Check 3621-3625",
    "  Review 3625-3628",
    "    shell 3626-3627",
  ]);
  // Merging later is not part of the run.
  expect(trace).toMatchObject({ running: false, end: START + (40 + HOUR) * 1000 });
  expect(trace.spans[1]?.children[2]?.entries).toEqual([13, 16, 17]);
});

it("leaves what is going on open, and closes it when the run ends in any way", () => {
  const running = buildTrace(story.slice(0, 10));
  expect(running.running).toBe(true);
  expect(outline(running.spans).at(-1)).toBe("    Bash 3612-?");
  const interrupted: HubEntry = {
    ...{ runId: "r1", seq: 10, at: "", thread: "coordinator", type: "finished", data: {} },
  };
  expect(outline(buildTrace([...story.slice(0, 10), interrupted]).spans).at(-1)).toBe(
    "    Bash 3612-3612",
  );
});

it("shows tools from logs that do not say when they ended", () => {
  const old = log([0, "coordinator", "goal"], [2, "coordinator", "tool", { name: "read_file" }]);
  expect(outline(buildTrace(old).spans)).toEqual(["Coordinator 0-?", "  read_file 2-2"]);
});

it("keeps an hour of waiting from hiding the work", () => {
  const trace = buildTrace(story);
  const place = timeAxis(trace);
  const at = (second: number) => place(START + second * 1000);
  expect(timeWaited(trace)).toBe(HOUR * 1000);
  expect(at(0)).toBe(0);
  expect(at(40 + HOUR)).toBe(1);
  expect(at(10 + HOUR) - at(10)).toBeLessThan(0.1);
  expect(at(40 + HOUR) - at(10 + HOUR)).toBeGreaterThan(0.6);
});

it("hides what is inside a collapsed step", () => {
  const { spans } = buildTrace(story);
  const rows = visibleRows(spans, new Set([0, 7]));
  expect(rows.map(({ span }) => span.name)).toEqual(["Coordinator", "Add it"]);
});

it("writes durations the way people say them", () => {
  expect([40, 2_340, 59_600, 125_000, 7_500_000].map(duration)).toEqual([
    ...["40 ms", "2.3 s", "1 min 0 s", "2 min 5 s", "2 h 5 min"],
  ]);
});

it("shows how long an audit measured", () => {
  const audit = log(
    [0, "coordinator", "goal", { goal: "Audit it", audit: true }],
    [9, "coordinator", "measured", { when: "before", durationMs: 8000 }],
    [9, "coordinator", "finished", { status: "done" }],
  );
  expect(outline(buildTrace(audit).spans).join("\n")).toContain("Measured the tests 1-9");
});
