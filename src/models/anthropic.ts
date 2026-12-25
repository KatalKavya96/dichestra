import Anthropic from "@anthropic-ai/sdk";
import type { Block, ListedModel, Message, ModelAdapter, ModelResponse } from "./types.js";

type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaMessageParam = Anthropic.Beta.BetaMessageParam;

/** Models that can hand a declined request to another Claude model on the server. */
const HAS_FALLBACK = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;

interface Access {
  apiKey?: string | undefined;
  baseURL?: string | undefined;
}

// Without a key the SDK looks for ANTHROPIC_API_KEY or an `ant auth login` profile.
const connect = ({ apiKey, baseURL }: Access) =>
  new Anthropic({ ...(apiKey ? { apiKey } : {}), ...(baseURL ? { baseURL } : {}) });

export async function anthropicModels(access: Access, signal: AbortSignal): Promise<ListedModel[]> {
  const models: ListedModel[] = [];
  for await (const { id, max_input_tokens } of connect(access).models.list({}, { signal })) {
    models.push({ id, ...(max_input_tokens ? { contextTokens: max_input_tokens } : {}) });
  }
  return models;
}

export function anthropicAdapter(options: Access & { id: string; model: string }): ModelAdapter {
  const { id, model } = options;
  const client = connect(options);
  return {
    id,
    async complete({ system, messages, tools, signal, maxOutputTokens = 64_000 }) {
      const response = await client.beta.messages
        .stream(
          {
            model,
            max_tokens: maxOutputTokens,
            system,
            // Each step resends the conversation so far, so caching it saves most of the cost.
            cache_control: { type: "ephemeral" },
            output_config: { effort: "high" },
            messages: messages.map(toAnthropic),
            tools: tools.map(({ name, description, inputSchema }) => ({
              name,
              description,
              input_schema: inputSchema as Anthropic.Beta.BetaTool.InputSchema,
            })),
            ...(HAS_FALLBACK.test(model)
              ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
              : {}),
          },
          signal ? { signal } : {},
        )
        .finalMessage();
      return fromAnthropic(response);
    },
  };
}

function toAnthropic(message: Message): BetaMessageParam {
  if (message.native) {
    return { role: "assistant", content: message.native as BetaMessage["content"] };
  }
  return { role: message.role, content: message.blocks.map(toAnthropicBlock) };
}

/** Another vendor may have named the call, and Anthropic is strict about names. */
const callId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

function toAnthropicBlock(block: Block): Anthropic.Beta.BetaContentBlockParam {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "tool_call":
      return { type: "tool_use", id: callId(block.id), name: block.name, input: block.input };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: callId(block.callId),
        content: block.content,
        is_error: block.isError,
      };
  }
}

function fromAnthropic(response: BetaMessage): ModelResponse {
  const blocks = response.content.flatMap((block): Block[] => {
    if (block.type === "text") return [{ type: "text", text: block.text }];
    if (block.type === "tool_use") {
      return [{ type: "tool_call", id: block.id, name: block.name, input: block.input }];
    }
    return [];
  });
  const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } =
    response.usage;
  const cached = cache_read_input_tokens ?? 0;
  return {
    message: { role: "assistant", blocks, native: response.content },
    stop: stopFrom(response.stop_reason),
    usage: {
      inputTokens: input_tokens + (cache_creation_input_tokens ?? 0) + cached,
      cachedInputTokens: cached,
      outputTokens: output_tokens,
    },
  };
}

function stopFrom(reason: BetaMessage["stop_reason"]): ModelResponse["stop"] {
  switch (reason) {
    case "end_turn":
      return "end";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "refused";
    case "max_tokens":
      return "max_tokens";
    default:
      throw new Error(`The model stopped for a reason we do not handle: ${reason}`);
  }
}
