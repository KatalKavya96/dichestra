import { asArray, asNumber, asObject, asString, type JsonObject } from "../json.js";
import type { AgentAdapter, AgentEvent, PlanLimit, Usage } from "./types.js";

const FOR_THINKING = {
  // In tokens. Ours are limited already, and a file that is cut off would only be read again.
  MAX_MCP_OUTPUT_TOKENS: "200000",
  // The user's environment can say that long calls go on in the background. Then Claude Code
  // would finish without the answer.
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
};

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
      if (job.budget) args.push("--max-budget-usd", job.budget.usd.toFixed(4));
      if (job.instructions) {
        args.push("--system-prompt", job.instructions, "--tools", "", "--strict-mcp-config");
        args.push("--disable-slash-commands", "--no-session-persistence");
      }
      if (!job.mcp) return { command: binary, args };

      const { name, url, token, timeoutMs } = job.mcp;
      const server = {
        type: "http",
        url,
        // Otherwise the tools hide behind Claude Code's tool search, and it may never look.
        alwaysLoad: true,
        // Without it, a call without an answer fails after a minute.
        ...(timeoutMs ? { timeout: timeoutMs } : {}),
        // Claude Code fills this in from the environment.
        // biome-ignore lint/suspicious/noTemplateCurlyInString: not a JavaScript template
        headers: { Authorization: "Bearer ${DICHESTRA_TOKEN}" },
      };
      args.push("--mcp-config", JSON.stringify({ mcpServers: { [name]: server } }));
      args.push("--allowedTools", `mcp__${name}`);
      return {
        command: binary,
        args,
        env: { DICHESTRA_TOKEN: token, ...(job.instructions ? FOR_THINKING : {}) },
      };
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
    case "user": // the results of its tools come back as messages to it
      return asArray(asObject(event.message).content).flatMap(parseContentBlock);
    case "rate_limit_event":
      return parsePlanLimits(asObject(event.rate_limit_info));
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
          ...(event.subtype === "error_max_budget_usd" ? { limit: "budget" as const } : {}),
          ...(event.subtype === "error_max_turns" ? { limit: "turns" as const } : {}),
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
    return [{ type: "tool", id: asString(block.id), name: asString(block.name), detail }];
  }
  if (block.type === "tool_result") {
    const { content } = block;
    const output =
      typeof content === "string"
        ? content
        : asArray(content)
            .map((part) => asString(asObject(part).text))
            .join("\n");
    return [
      { type: "tool_result", id: asString(block.tool_use_id), ok: block.is_error !== true, output },
    ];
  }
  return [];
}

const LIMIT_NAMES: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "Weekly limit",
  seven_day_opus: "Weekly limit for Opus",
  seven_day_sonnet: "Weekly limit for Sonnet",
  overage: "Extra usage",
};

/** Sent only when Claude Code is signed in with a plan. */
function parsePlanLimits(info: JsonObject): AgentEvent[] {
  // `unifiedWindows` has every limit. Without it, the event is about one of them.
  const windows = Object.entries(asObject(info.unifiedWindows));
  if (windows.length === 0) windows.push([asString(info.rateLimitType), info]);
  const limits = windows.flatMap(([id, raw]): PlanLimit[] => {
    const { utilization, resetsAt } = asObject(raw);
    if (!id || typeof utilization !== "number") return [];
    return [
      {
        name: LIMIT_NAMES[id] ?? id.replaceAll("_", " "),
        usedPercent: Math.round(utilization * 100),
        resetsAt: typeof resetsAt === "number" ? new Date(resetsAt * 1000).toISOString() : null,
      },
    ];
  });
  return limits.length > 0 ? [{ type: "plan_limits", limits }] : [];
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
