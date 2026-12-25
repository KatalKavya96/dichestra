import { describe, expect, it } from "vitest";
import { claudeCodeAdapter } from "../src/agents/claude-code.js";
import { codexAdapter } from "../src/agents/codex.js";
import { claudeResult, codexTurn } from "./helpers.js";

const job = { prompt: "secret task", cwd: "/work", limits: { timeoutMs: 1000, maxTurns: 7 } };

describe("commands", () => {
  it("never puts the prompt in the arguments", () => {
    for (const adapter of [claudeCodeAdapter(), codexAdapter()]) {
      expect(adapter.command(job).args).not.toContain("secret task");
    }
  });

  it("passes the turn limit only to the agent that has one", () => {
    expect(claudeCodeAdapter().command(job).args.join(" ")).toContain("--max-turns 7");
    expect(codexAdapter().command(job).args.join(" ")).not.toContain("turns");
  });
});

describe("attaching memory", () => {
  it("keeps the token out of the arguments, where any user could see it", () => {
    const mcp = { name: "dichestra", url: "http://127.0.0.1:1/mcp", token: "s3cret" };
    for (const adapter of [claudeCodeAdapter(), codexAdapter()]) {
      const { args, env } = adapter.command({ ...job, mcp });
      expect(args.join(" ")).toContain(mcp.url);
      expect(args.join(" ")).not.toContain("s3cret");
      expect(env).toEqual({ DICHESTRA_TOKEN: "s3cret" });
    }
  });
});

it("loads the memory tools up front in Claude Code", () => {
  const mcp = { name: "dichestra", url: "http://127.0.0.1:1/mcp", token: "t" };
  const { args } = claudeCodeAdapter().command({ ...job, mcp });
  const config = JSON.parse(args[args.indexOf("--mcp-config") + 1] ?? "");
  expect(config.mcpServers.dichestra.alwaysLoad).toBe(true);
});

it("gives an agent that only thinks no tools of its own, and time to wait", () => {
  const mcp = { name: "dichestra", url: "http://127.0.0.1:1/mcp", token: "t", timeoutMs: 5_000 };
  const thinking = { ...job, mcp, instructions: 'Say "yes"' };
  const claude = claudeCodeAdapter().command(thinking);
  expect(claude.args[claude.args.indexOf("--tools") + 1]).toBe("");
  expect(claude.args.join(" ")).toContain('"timeout":5000');
  expect(claude.env).toMatchObject({ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0" });
  const codex = codexAdapter().command(thinking).args.join(" ");
  expect(codex).toContain("features.shell_tool=false");
  expect(codex).toContain("tool_timeout_sec=5");
  expect(codex).toContain('developer_instructions="Say \\"yes\\""');
});

describe("usage", () => {
  it("means the same thing for both vendors", () => {
    // The same call: 100 input tokens, 70 of them cached. Claude reports the parts,
    // Codex reports the total.
    const [claude] = claudeCodeAdapter().createParser()(claudeResult());
    const [codex] = codexAdapter().createParser()(codexTurn);
    const expected = { inputTokens: 100, cachedInputTokens: 70, outputTokens: 5 };
    expect(claude).toMatchObject({ usage: expected, costUsd: 0.02 });
    expect(codex).toMatchObject({ usage: expected, costUsd: null });
  });
});

describe("Claude Code events", () => {
  it("treats is_error as a failure even when the subtype says success", () => {
    const raw = claudeResult({ is_error: true, result: "Not logged in" });
    expect(claudeCodeAdapter().createParser()(raw)).toMatchObject([
      { type: "result", ok: false, text: "Not logged in" },
    ]);
  });

  it("reads text and tool calls from one message", () => {
    const content = [
      { type: "text", text: "Editing" },
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "a.ts" } },
    ];
    expect(claudeCodeAdapter().createParser()({ type: "assistant", message: { content } })).toEqual(
      [
        { type: "message", text: "Editing" },
        { type: "tool", id: "t1", name: "Edit", detail: "a.ts" },
      ],
    );
  });

  it("reads what a tool answered, as text or in parts", () => {
    const content = [
      { type: "tool_result", tool_use_id: "t1", content: "No such file", is_error: true },
      { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "hello" }] },
    ];
    expect(claudeCodeAdapter().createParser()({ type: "user", message: { content } })).toEqual([
      { type: "tool_result", id: "t1", ok: false, output: "No such file" },
      { type: "tool_result", id: "t2", ok: true, output: "hello" },
    ]);
  });

  it("reads every plan limit, or the one an older version reports", () => {
    const parse = claudeCodeAdapter().createParser();
    // What Claude Code 2.1.358 sends when it is signed in with a plan.
    const weekly = { utilization: 0.81, resetsAt: 1798542860, status: "allowed_warning" };
    const session = { utilization: 0.42, resetsAt: 1798142860, status: "allowed" };
    const older = { ...weekly, rateLimitType: "seven_day" };
    const info = { ...older, unifiedWindows: { five_hour: session, seven_day: weekly } };
    const weeklyLimit = {
      ...{ name: "Weekly limit", usedPercent: 81, resetsAt: "2026-12-29T11:14:20.000Z" },
    };
    expect(parse({ type: "rate_limit_event", rate_limit_info: info })).toEqual([
      {
        type: "plan_limits",
        limits: [
          { name: "5-hour limit", usedPercent: 42, resetsAt: "2026-12-24T20:07:40.000Z" },
          weeklyLimit,
        ],
      },
    ]);
    expect(parse({ type: "rate_limit_event", rate_limit_info: older })).toEqual([
      { type: "plan_limits", limits: [weeklyLimit] },
    ]);
    expect(parse({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })).toEqual([]);
  });
});

describe("Codex events", () => {
  it("uses the last message as the result text", () => {
    const parse = codexAdapter().createParser();
    parse({ type: "item.completed", item: { type: "agent_message", text: "All done" } });
    expect(parse(codexTurn)).toMatchObject([{ type: "result", ok: true, text: "All done" }]);
  });

  it("tells when a tool starts and ends, and never reports a call twice", () => {
    const parse = codexAdapter().createParser();
    const command = { id: "i1", type: "command_execution", command: "npm test" };
    const call = { type: "tool", id: "i1", name: "shell", detail: "npm test" };
    expect(parse({ type: "item.started", item: command })).toEqual([call]);
    const done = { ...command, aggregated_output: "1 failed", exit_code: 1, status: "failed" };
    const result = { type: "tool_result", id: "i1", ok: false, output: "1 failed" };
    expect(parse({ type: "item.completed", item: done })).toEqual([result]);
    // Without a start, the end has to stand for both.
    expect(codexAdapter().createParser()({ type: "item.completed", item: done })).toEqual([
      call,
      result,
    ]);
  });

  it("reports a failed turn", () => {
    const raw = { type: "turn.failed", error: { message: "quota" } };
    expect(codexAdapter().createParser()(raw)).toMatchObject([{ ok: false, text: "quota" }]);
  });
});

it("ignores events it does not know", () => {
  for (const adapter of [claudeCodeAdapter(), codexAdapter()]) {
    const parse = adapter.createParser();
    for (const raw of [{ type: "brand_new" }, null, 3, [], { type: "assistant" }]) {
      expect(parse(raw)).toEqual([]);
    }
  }
});

describe("budgets", () => {
  const price = { input: 2, output: 10 };
  const withBudget = { ...job, budget: { usd: 0.5, price } };

  it("lets each agent's own program stop at the limit", () => {
    expect(claudeCodeAdapter().command(withBudget).args.join(" ")).toContain(
      "--max-budget-usd 0.5",
    );
    // Codex counts tokens. One of output is the unit, and input weighs a fifth of that.
    const codex = codexAdapter().command(withBudget).args.join(" ");
    expect(codex).toContain("features.rollout_budget.limit_tokens=50000");
    expect(codex).toContain("features.rollout_budget.prefill_token_weight=0.2");
    expect(codexAdapter().command(job).args.join(" ")).not.toContain("budget");
  });

  it("tells a limit from a failure, since another agent would not get further", () => {
    const over = claudeResult({ subtype: "error_max_budget_usd", is_error: true });
    expect(claudeCodeAdapter().createParser()(over)).toMatchObject([
      { ok: false, limit: "budget" },
    ]);
    const turns = claudeResult({ subtype: "error_max_turns", is_error: true });
    expect(claudeCodeAdapter().createParser()(turns)).toMatchObject([{ limit: "turns" }]);
    const failed = (message: string) =>
      codexAdapter().createParser()({ type: "turn.failed", error: { message } })[0];
    expect(failed("budget reached")).toMatchObject({ limit: "budget" });
    expect(failed("You've hit your usage limit")).not.toHaveProperty("limit");
  });
});
