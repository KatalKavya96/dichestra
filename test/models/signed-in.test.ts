import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import type { Agent } from "../../src/agents/types.js";
import { Budget, BudgetSpent } from "../../src/budget/budget.js";
import { modelWithin } from "../../src/budget/spending.js";
import { coordinate, type PlanDecision } from "../../src/coordinator/coordinate.js";
import { withBackup } from "../../src/models/backup.js";
import { signedInModel } from "../../src/models/signed-in.js";
import type { ModelAdapter } from "../../src/models/types.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempDir, tempRepo } from "../helpers.js";

const claude: Agent = { adapter: claudeCodeAdapter(FAKE_AGENT) };
const codex: Agent = { adapter: codexAdapter(FAKE_AGENT) };
const said = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });

const plan = {
  summary: "One part",
  tasks: [
    {
      ...{ id: "api", agent: "claude", title: "The API", owns: ["api.txt"], done_when: "Done" },
      goal: JSON.stringify({ write: { "api.txt": "a\n" }, emit: [claudeResult()] }),
    },
  ],
};

const start = async (
  model: ModelAdapter,
  script: object,
  decide: () => PlanDecision = () => ({ type: "approve" }),
  signal?: AbortSignal,
) =>
  coordinate({
    ...{ cwd: await tempRepo(), goal: JSON.stringify(script), model, signal, merge: false },
    agents: { claude },
    limits: { timeoutMs: 10_000 },
    approve: async () => decide(),
  });

it("plans through a program that is signed in, and tells it what the agents did", async () => {
  for (const [id, agent, end] of [
    ["claude", claude, [claudeResult({ result: "The API is there." })]],
    ["codex", codex, [said("The API is there."), codexTurn]],
  ] as const) {
    const answers = path.join(await tempDir(), "answers.json");
    const script = {
      mcp: [
        ["read_file", { path: "app.txt" }],
        ["submit_plan", { summary: "Nothing", tasks: [] }],
        ["submit_plan", plan],
      ],
      ...{ answers, emit: end },
    };
    const result = await start(signedInModel(id, agent), script);
    expect(result).toMatchObject({ text: "The API is there.", usage: { inputTokens: 100 } });
    expect(result.report?.threads).toMatchObject([{ id: "api", files: ["api.txt"] }]);
    const [file, refused, done] = JSON.parse(await readFile(answers, "utf8"));
    expect(file).toBe("one\n");
    expect(refused).toContain("tasks");
    expect(done.tasks).toMatchObject([{ id: "api", status: "completed" }]);
  }
});

it("leaves no program behind when the user says no", async () => {
  const pid = path.join(await tempDir(), "pid");
  const script = { pid, mcp: [["submit_plan", plan]] };
  const result = await start(signedInModel("claude", claude), script, () => ({ type: "cancel" }));
  expect(result.cancelled).toBe(true);
  const id = Number(await readFile(pid, "utf8"));
  await vi.waitFor(() => expect(() => process.kill(id, 0)).toThrow(), { timeout: 5_000 });
});

it("says why the program gave up", async () => {
  const script = { emit: [claudeResult({ is_error: true, result: "Please run /login" })], exit: 1 };
  const result = await start(signedInModel("claude", claude), script);
  expect(result.error).toBe("Claude Code: Please run /login");
});

it("can take over from another model, and keeps to the budget", async () => {
  const broken: ModelAdapter = {
    id: "a/one",
    async complete({ messages }) {
      if (messages.length > 1) throw new Error("Out of credit");
      const call = { type: "tool_call" as const, id: "1", name: "look", input: {} };
      const usage = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 };
      return { message: { role: "assistant", blocks: [call] }, stop: "tool_calls", usage };
    },
  };
  const budget = new Budget(1);
  const seen = path.join(await tempDir(), "prompt.txt");
  const file = path.join(await tempDir(), "args.json");
  const spending = { budget, priceOf: () => undefined };
  const model = withBackup(
    broken,
    modelWithin(signedInModel("claude", claude), spending),
    () => {},
  );
  const ask = { system: "Be brief", tools: [] };
  const script = { prompt: seen, argsIn: file, emit: [claudeResult({ result: "Went on" })] };
  const first = {
    role: "user" as const,
    blocks: [{ type: "text" as const, text: JSON.stringify(script) }],
  };
  const { message } = await model.complete({ ...ask, messages: [first] });
  const result = { type: "tool_result" as const, callId: "1", content: "42 files", isError: false };
  const messages = [first, message, { role: "user" as const, blocks: [result] }];
  const answer = await model.complete({ ...ask, messages });
  expect(answer).toMatchObject({ stop: "end", message: { blocks: [{ text: "Went on" }] } });
  expect(await readFile(seen, "utf8")).toContain("42 files");
  expect(JSON.parse(await readFile(file, "utf8")).join(" ")).toContain("--max-budget-usd 0.2125");
  expect(budget.state).toEqual({ limit: 1, spent: 0.02, held: 0 });

  const poor = modelWithin(signedInModel("claude", claude), {
    ...spending,
    budget: new Budget(0.01),
  });
  await expect(poor.complete({ ...ask, messages: [first] })).rejects.toThrow(BudgetSpent);
});
