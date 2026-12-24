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
      { type: "tool_use", name: "Edit", input: { file_path: "a.ts" } },
    ];
    expect(claudeCodeAdapter().createParser()({ type: "assistant", message: { content } })).toEqual(
      [
        { type: "message", text: "Editing" },
        { type: "tool", name: "Edit", detail: "a.ts" },
      ],
    );
  });
});

describe("Codex events", () => {
  it("uses the last message as the result text", () => {
    const parse = codexAdapter().createParser();
    parse({ type: "item.completed", item: { type: "agent_message", text: "All done" } });
    expect(parse(codexTurn)).toMatchObject([{ type: "result", ok: true, text: "All done" }]);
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
