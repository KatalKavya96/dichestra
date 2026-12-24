import { asArray, asNumber, asObject, asString, type JsonObject } from "../json.js";
import type { AgentAdapter, AgentEvent, Usage } from "./types.js";

export function claudeCodeAdapter(binary = "claude"): AgentAdapter {
  return {
    id: "claude",
    label: "Claude Code",
    capabilities: { maxTurns: true, reportsCost: true },
    command(job) {
      const args = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose", // required by the CLI for stream-json in print mode
        "--permission-mode",
        // Without a terminal nobody can approve an edit, so "default" refuses them.
        job.readOnly ? "default" : "acceptEdits",
      ];
      if (job.model) args.push("--model", job.model);
      if (job.limits.maxTurns !== undefined) args.push("--max-turns", String(job.limits.maxTurns));
      if (!job.mcp) return { command: binary, args };

      const { name, url, token } = job.mcp;
      const server = {
        type: "http",
        url,
        // Otherwise the tools hide behind Claude Code's tool search, and it may never look.
        alwaysLoad: true,
        // Claude Code fills this in from the environment.
        // biome-ignore lint/suspicious/noTemplateCurlyInString: not a JavaScript template
        headers: { Authorization: "Bearer ${DICHESTRA_TOKEN}" },
      };
      args.push("--mcp-config", JSON.stringify({ mcpServers: { [name]: server } }));
      args.push("--allowedTools", `mcp__${name}`);
      return { command: binary, args, env: { DICHESTRA_TOKEN: token } };
    },
    createParser: () => parseClaudeEvent,
  };
}

function parseClaudeEvent(raw: unknown): AgentEvent[] {
  const event = asObject(raw);
  switch (event.type) {
    case "system":
      return event.subtype === "init"
        ? [{ type: "session", sessionId: asString(event.session_id) }]
        : [];
    case "assistant":
      return asArray(asObject(event.message).content).flatMap(parseContentBlock);
    case "result": {
      const errors = asArray(event.errors).map(asString).filter(Boolean).join("; ");
      return [
        {
          type: "result",
          // `subtype` can be "success" on a run that failed, such as one with no
          // login, so `is_error` has to be checked as well.
          ok: event.subtype === "success" && event.is_error !== true,
          text: asString(event.result) || errors || asString(event.subtype),
          usage: event.usage ? parseUsage(asObject(event.usage)) : null,
          costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : null,
        },
      ];
    }
    default:
      return [];
  }
}

function parseContentBlock(raw: unknown): AgentEvent[] {
  const block = asObject(raw);
  if (block.type === "text") return [{ type: "message", text: asString(block.text) }];
  if (block.type === "tool_use") {
    const input = asObject(block.input);
    const detail =
      asString(input.file_path) || asString(input.command) || asString(input.pattern) || "";
    return [{ type: "tool", name: asString(block.name), detail }];
  }
  return [];
}

function parseUsage(usage: JsonObject): Usage {
  const cacheRead = asNumber(usage.cache_read_input_tokens);
  return {
    inputTokens:
      asNumber(usage.input_tokens) + asNumber(usage.cache_creation_input_tokens) + cacheRead,
    cachedInputTokens: cacheRead,
    outputTokens: asNumber(usage.output_tokens),
  };
}
