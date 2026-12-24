import { expect, it } from "vitest";
import { z } from "zod";
import { runLoop, ToolError } from "../../src/coordinator/loop.js";
import { tool } from "../../src/coordinator/repo-tools.js";
import type { ModelAdapter } from "../../src/models/types.js";
import { scriptedModel } from "./helpers.js";

const double = tool({
  name: "double",
  description: "Doubles a number",
  input: z.strictObject({ n: z.number() }),
  run({ n }) {
    if (n === 0) throw new ToolError("Zero is not allowed");
    if (n < 0) throw new Error("bug");
    return String(n * 2);
  },
});
const loop = (model: ModelAdapter, maxSteps = 5) =>
  runLoop({ model, system: "", prompt: "go", tools: [double], maxSteps });

it("runs every call in a turn and returns the results together, in order", async () => {
  const { model, results } = scriptedModel([
    [
      ["double", { n: 2 }],
      ["double", { n: 5 }],
    ],
    "done",
  ]);
  expect(await loop(model)).toBe("done");
  expect(results(1).map((r) => r.content)).toEqual(["4", "10"]);
});

it("lets the model recover from its mistakes", async () => {
  const { model, results } = scriptedModel([
    [
      ["double", { n: "two" }],
      ["double", "{broken"],
      ["double", { n: 0 }],
      ["triple", {}],
    ],
    "done",
  ]);
  expect(await loop(model)).toBe("done");
  expect(results(1).every((r) => r.isError)).toBe(true);
  expect(results(1)[2]?.content).toBe("Zero is not allowed");
});

it("does not hide a bug in a tool from us", async () => {
  await expect(loop(scriptedModel([[["double", { n: -1 }]]]).model)).rejects.toThrow("bug");
});

it("never rewrites what it already sent", async () => {
  const { model, seen } = scriptedModel([[["double", { n: 1 }]], [["double", { n: 2 }]], "done"]);
  await loop(model);
  for (const [index, earlier] of seen.slice(0, -1).entries()) {
    expect(seen[index + 1]?.slice(0, earlier.length)).toEqual(earlier);
  }
});

it("stops a model that never finishes", async () => {
  const { model, seen } = scriptedModel(Array(9).fill([["double", { n: 1 }]]));
  await expect(loop(model, 3)).rejects.toThrow("within 3 steps");
  expect(seen).toHaveLength(3);
});

it("does not run calls from an answer that was cut off", async () => {
  const blocks = [{ type: "tool_call" as const, id: "1", name: "double", input: { n: -1 } }];
  const { model } = scriptedModel([{ stop: "max_tokens", message: { role: "assistant", blocks } }]);
  await expect(loop(model)).rejects.toThrow("ran out of output tokens");
});
