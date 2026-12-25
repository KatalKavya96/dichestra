import type { Price } from "../budget/prices.js";

/**
 * Token usage in one vendor-neutral shape.
 *
 * `inputTokens` is always the TOTAL input, cached tokens included. Vendors disagree here:
 * Claude reports cached tokens separately from `input_tokens`, Codex counts them inside it.
 * Each adapter converts to this definition so the numbers can be compared.
 */
export interface Usage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** How much of a subscription is used up, as the vendor's own program reports it. */
export interface PlanLimit {
  /** For people, such as "5-hour limit". */
  name: string;
  usedPercent: number;
  /** When it starts again from zero, as an ISO time. */
  resetsAt: string | null;
}

export type AgentEvent =
  | { type: "session"; sessionId: string }
  | { type: "message"; text: string }
  | { type: "tool"; id: string; name: string; detail: string }
  /** The end of the tool call with the same `id`. */
  | { type: "tool_result"; id: string; ok: boolean; output: string }
  | { type: "plan_limits"; limits: PlanLimit[] }
  | { type: "warning"; message: string }
  | ResultEvent
  /** Someone else goes on with the work. */
  | {
      type: "switched";
      from: string;
      to: string;
      reason: string;
      /** What the first one had used, if it was an agent. */
      used?: { usage: Usage | null; costUsd: number | null };
    };

export interface ResultEvent {
  type: "result";
  ok: boolean;
  text: string;
  usage: Usage | null;
  costUsd: number | null;
  /** Set if the agent stopped at a limit that we gave it. */
  limit?: "budget" | "turns";
}

export interface AgentLimits {
  timeoutMs: number;
  /** Only some agents can enforce this. See `AgentCapabilities.maxTurns`. */
  maxTurns?: number;
}

/** An MCP server to attach to the agent. */
export interface McpServerRef {
  name: string;
  url: string;
  token: string;
  /** How long a call may take, if that is longer than the agent would wait by itself. */
  timeoutMs?: number;
}

export interface AgentJob {
  prompt: string;
  cwd: string;
  limits: AgentLimits;
  model?: string;
  mcp?: McpServerRef;
  /** The agent may look but not change files. For reviewers. */
  readOnly?: boolean;
  /** It is to think and not to build. These replace its own instructions, and it has no tools but ours. */
  instructions?: string;
  /** The agent has to stop by itself when this is used up. */
  budget?: { usd: number; price?: Price };
}

/** An agent that work can be given to. */
export interface Agent {
  adapter: AgentAdapter;
  model?: string | undefined;
  /** A cheaper model, for tasks that are easy. */
  easyModel?: string | undefined;
}

export interface AgentCapabilities {
  maxTurns: boolean;
  /** If it does not, a budget needs the price of its model, from this provider's list. */
  reportsCost: boolean;
  priceFrom?: string;
}

export interface CommandSpec {
  command: string;
  args: string[];
  /** Added to the environment. Secrets go here, because arguments show up in `ps`. */
  env?: Record<string, string>;
}

/** Turns one vendor's JSON events into ours. Holds state, so create one per run. */
export type EventParser = (raw: unknown) => AgentEvent[];

/**
 * Everything Dichestra needs to know about one vendor's CLI. Adapters only describe
 * the command and translate its output; starting, timing out and killing the process
 * is shared code in `process.ts`.
 */
export interface AgentAdapter {
  id: string;
  label: string;
  capabilities: AgentCapabilities;
  /** The prompt is sent on stdin, so it must not appear in the arguments. */
  command(job: AgentJob): CommandSpec;
  createParser(): EventParser;
}
