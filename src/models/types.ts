import type { Usage } from "../agents/types.js";
import type { Spending } from "../budget/spending.js";

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; callId: string; content: string; isError: boolean };

export interface Message {
  role: "user" | "assistant";
  blocks: Block[];
  /**
   * The vendor's own version of an assistant message. It is sent back unchanged on the
   * next call, because it can hold parts we have no name for, such as signed reasoning.
   */
  native?: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the input. */
  inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  /** Also ends what an adapter keeps open between the calls of one conversation. */
  signal?: AbortSignal | undefined;
  /** Without it, the adapter decides. */
  maxOutputTokens?: number;
}

export interface ModelResponse {
  message: Message;
  /** Tool calls may only be run on `tool_calls`. On any other stop they can be incomplete. */
  stop: "end" | "tool_calls" | "max_tokens" | "refused";
  usage: Usage;
}

/** A model API. It has no memory: every call sends the whole conversation. */
export interface ModelAdapter {
  id: string;
  /** It cannot ask for several things at once, so it needs more steps for the same work. */
  oneCallAtATime?: boolean;
  /** The same model with a budget, if it has to keep to one in a way of its own. */
  within?(spending: Spending): ModelAdapter;
  complete(request: ModelRequest): Promise<ModelResponse>;
}

/** A model that a provider offers. */
export interface ListedModel {
  /** The provider's own name for it. */
  id: string;
  /** How much it can read at once, if the provider says so. */
  contextTokens?: number;
  /** Dollars for a million tokens, if known. */
  price?: { input: number; output: number };
}

export function textOf(message: Message): string {
  return message.blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}
