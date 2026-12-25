import { expect, it } from "vitest";
import { type CellResult, chance, conclude, duel, summarize } from "../../src/eval/numbers.js";

const cell = (task: string, lineup: string, result: CellResult["result"], usd = 1): CellResult => ({
  ...{ task, lineup, result, usd, attempt: 1, reason: "", durationMs: 1000 },
});

it("knows how often luck alone splits the tasks this unevenly", () => {
  // Five heads in a row, or five tails: 2 of 32.
  expect(chance(5, 0)).toBeCloseTo(2 / 32);
  expect(chance(6, 0)).toBeLessThan(0.05);
  expect(chance(8, 1)).toBeCloseTo(20 / 512);
  expect(chance(3, 3)).toBe(1);
  expect(chance(0, 0)).toBe(1);
});

it("does not call a lucky line-up better", () => {
  const tasks = Array.from({ length: 6 }, (_, index) => `t${index}`);
  const setup = {
    ...{ tasks: tasks.map((id) => ({ id, type: "bug" })), repeat: 1, budgetUsd: 1 },
    lineups: ["a", "b", "c"].map((id) => ({ id, about: "" })),
  };
  const cells = tasks.flatMap((id, index) => [
    cell(id, "a", "passed", 2),
    cell(id, "b", "failed"),
    cell(id, "c", index < 4 ? "passed" : index === 4 ? "failed" : "broken"),
  ]);
  expect(duel(cells, "a", "c")).toEqual({ wins: 1, losses: 0 });
  const rows = summarize(setup, cells);
  expect(rows.map(({ lineup, usdPerSolved }) => [lineup, usdPerSolved])).toEqual([
    ["a", 2],
    // What failed was paid for too. What broke is not counted.
    ["c", 5 / 4],
    ["b", null],
  ]);
  const text = conclude(rows, cells);
  expect(text).toContain("better than c on 1 task and worse on 0. That can be luck.");
  expect(text).toContain("better than b on 6 tasks and worse on 0. That is unlikely to be luck.");
});
