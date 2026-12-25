import { z } from "zod";
import type { AgentEvent } from "../agents/types.js";
import {
  type Block,
  type Message,
  type ModelAdapter,
  type ModelResponse,
  textOf,
} from "../models/types.js";

export interface Tool<Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: Schema;
  run(input: z.output<Schema>): Promise<string> | string;
}

/** Reports tool calls the way agents do, so that everything downstream treats them alike. */
export function toolEvents(tell: (event: AgentEvent) => void) {
  return {
    onToolCall({ id, name, input }: ToolCall) {
      tell({ type: "tool", id, name, detail: Object.values(input ?? {}).join(" ") });
    },
    onToolResult({ id }: ToolCall, output: string, isError: boolean) {
      tell({ type: "tool_result", id, ok: !isError, output });
    },
  };
}

/** Reading ten files is one step for a model that asks for all of them at once. */
const MORE_STEPS = 5;

/** A failure the model should hear about and can recover from. Anything else ends the loop. */
export class ToolError extends Error {}

type ToolCall = Extract<Block, { type: "tool_call" }>;

export interface LoopOptions {
  model: ModelAdapter;
  system: string;
  prompt: string;
  tools: Tool[];
  maxSteps: number;
  signal?: AbortSignal | undefined;
  onResponse?: (response: ModelResponse, durationMs: number) => void;
  onToolCall?: (call: ToolCall) => void;
  onToolResult?: (call: ToolCall, content: string, isError: boolean) => void;
}

/**
 * The agent loop: ask the model, run the tools it calls, show it the results, repeat
 * until it answers without calling a tool. Returns that answer.
 *
 * `messages` only ever grows. Rewriting earlier messages would throw away the vendor's
 * prompt cache, and some models reject a history that has been edited.
 */
export async function runLoop(options: LoopOptions): Promise<string> {
  // Some models are a program that stays open. This makes sure that it does not outlive us.
  const done = new AbortController();
  const signals = options.signal ? [options.signal, done.signal] : [done.signal];
  try {
    return await converse({ ...options, signal: AbortSignal.any(signals) });
  } finally {
    done.abort();
  }
}

async function converse(options: LoopOptions): Promise<string> {
  const { model, system, prompt, tools, maxSteps, signal } = options;
  const messages: Message[] = [{ role: "user", blocks: [{ type: "text", text: prompt }] }];
  const specs = tools.map(({ name, description, input }) => ({
    name,
    description,
    inputSchema: z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>,
  }));

  for (let step = 0; step < maxSteps * (model.oneCallAtATime ? MORE_STEPS : 1); step++) {
    const startedAt = Date.now();
    const response = await model.complete({ system, messages, tools: specs, signal });
    options.onResponse?.(response, Date.now() - startedAt);
    messages.push(response.message);

    if (response.stop === "end") return textOf(response.message);
    if (response.stop === "refused") throw new Error(`${model.id} declined this request`);
    if (response.stop === "max_tokens") throw new Error(`${model.id} ran out of output tokens`);

    const results: Block[] = [];
    for (const block of response.message.blocks) {
      if (block.type !== "tool_call") continue;
      signal?.throwIfAborted();
      options.onToolCall?.(block);
      const { content, isError } = await callTool(tools, block.name, block.input);
      options.onToolResult?.(block, content, isError);
      results.push({ type: "tool_result", callId: block.id, content, isError });
    }
    // Every call needs an answer, and all of them go back in one message.
    messages.push({ role: "user", blocks: results });
  }
  throw new Error(`${model.id} did not finish within ${maxSteps} steps`);
}

async function callTool(tools: Tool[], name: string, input: unknown) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) return { content: `There is no tool named ${name}`, isError: true };
  const parsed = tool.input.safeParse(input);
  if (!parsed.success) return { content: z.prettifyError(parsed.error), isError: true };
  try {
    return { content: await tool.run(parsed.data), isError: false };
  } catch (error) {
    if (error instanceof ToolError) return { content: error.message, isError: true };
    throw error;
  }
}
