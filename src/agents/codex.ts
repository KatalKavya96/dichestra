import { asArray, asNumber, asObject, asString } from "../json.js";
import type { AgentAdapter, AgentEvent, EventParser, Usage } from "./types.js";

export function codexAdapter(binary = "codex"): AgentAdapter {
  return {
    id: "codex",
    label: "Codex",
    // `codex exec` has no turn limit and reports tokens but not money.
    capabilities: { maxTurns: false, reportsCost: false },
    command(job) {
      const sandbox = job.readOnly ? "read-only" : "workspace-write";
      const args = ["exec", "--json", "--sandbox", sandbox, "--cd", job.cwd];
      if (job.model) args.push("--model", job.model);
      const env: Record<string, string> = {};
      if (job.mcp) {
        const { name, url, token } = job.mcp;
        const settings = {
          url,
          bearer_token_env_var: "DICHESTRA_TOKEN",
          // Nobody is there to approve a call, and these tools only touch shared memory.
          default_tools_approval_mode: "approve",
        };
        for (const [key, value] of Object.entries(settings)) {
          args.push("-c", `mcp_servers.${name}.${key}=${JSON.stringify(value)}`);
        }
        env.DICHESTRA_TOKEN = token;
      }
      args.push("-"); // read the prompt from stdin
      return { command: binary, args, env };
    },
    createParser: createCodexParser,
  };
}

function createCodexParser(): EventParser {
  // Codex sends its final answer and its usage in different events.
  let lastMessage = "";
  const running = new Set<string>();

  return (raw: unknown): AgentEvent[] => {
    const event = asObject(raw);
    switch (event.type) {
      case "thread.started":
        return [{ type: "session", sessionId: asString(event.thread_id) }];
      case "item.started": {
        const call = parseCall(asObject(event.item));
        if (call) running.add(call.id);
        return call ? [call] : [];
      }
      case "item.completed": {
        const item = asObject(event.item);
        if (item.type === "agent_message") lastMessage = asString(item.text);
        const call = parseCall(item);
        if (!call) return parseItem(item);
        const result = parseResult(call.id, item);
        // Some calls are only reported once they are done.
        return running.delete(call.id) ? [result] : [call, result];
      }
      case "turn.completed":
        return [
          {
            type: "result",
            ok: true,
            text: lastMessage,
            usage: event.usage ? parseUsage(event.usage) : null,
            costUsd: null,
          },
        ];
      case "turn.failed":
        return [failure(asString(asObject(event.error).message))];
      case "error":
        // Codex also sends these for problems it recovers from. `turn.failed` or
        // the exit code decides whether the run failed.
        return [{ type: "warning", message: asString(event.message) }];
      default:
        return [];
    }
  };
}

function failure(message: string): AgentEvent {
  return {
    type: "result",
    ok: false,
    text: message || "Codex reported a failed turn",
    usage: null,
    costUsd: null,
  };
}

type ToolCall = Extract<AgentEvent, { type: "tool" }>;

function parseCall(item: Record<string, unknown>): ToolCall | undefined {
  const call = (name: string, detail: string): ToolCall => ({
    ...{ type: "tool", id: asString(item.id), name, detail },
  });
  switch (item.type) {
    case "command_execution":
      return call("shell", asString(item.command));
    case "file_change": {
      const paths = asArray(item.changes).map((change) => asString(asObject(change).path));
      return call("edit", paths.join(", "));
    }
    case "mcp_tool_call":
      return call(`${asString(item.server)}.${asString(item.tool)}`, "");
    default:
      return undefined;
  }
}

function parseResult(id: string, item: Record<string, unknown>): AgentEvent {
  const answer = asArray(asObject(item.result).content).map((part) =>
    asString(asObject(part).text),
  );
  const output =
    asString(item.aggregated_output) || asString(asObject(item.error).message) || answer.join("\n");
  return { type: "tool_result", id, ok: item.status !== "failed", output };
}

function parseItem(item: Record<string, unknown>): AgentEvent[] {
  switch (item.type) {
    case "agent_message":
      return [{ type: "message", text: asString(item.text) }];
    case "error":
      return [{ type: "warning", message: asString(item.message) }];
    default:
      return [];
  }
}

function parseUsage(raw: unknown): Usage {
  const usage = asObject(raw);
  return {
    inputTokens: asNumber(usage.input_tokens),
    cachedInputTokens: asNumber(usage.cached_input_tokens),
    outputTokens: asNumber(usage.output_tokens),
  };
}
