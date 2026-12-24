import OpenAI from "openai";
import {
  type Block,
  type Message,
  type ModelAdapter,
  type ModelResponse,
  textOf,
} from "./types.js";

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export interface OpenAICompatibleOptions {
  provider: string;
  model: string;
  baseURL: string;
  apiKey: string;
}

/** Works with any vendor that copies OpenAI's Chat Completions API, which most do. */
export function openAICompatibleAdapter(options: OpenAICompatibleOptions): ModelAdapter {
  const { provider, model, baseURL, apiKey } = options;
  const client = new OpenAI({ baseURL, apiKey });
  return {
    id: `${provider}/${model}`,
    async complete({ system, messages, tools, signal }) {
      const response = await client.chat.completions.create(
        {
          model,
          messages: [{ role: "system", content: system }, ...messages.flatMap(toOpenAI)],
          tools: tools.map(({ name, description, inputSchema }) => ({
            type: "function",
            function: { name, description, parameters: inputSchema },
          })),
        },
        signal ? { signal } : {},
      );
      return fromOpenAI(response);
    },
  };
}

function toOpenAI(message: Message): ChatMessage[] {
  if (message.native) return [message.native as ChatMessage];
  // Tool results are messages of their own here, not blocks inside a user message.
  const results = message.blocks.flatMap((block): ChatMessage[] =>
    block.type === "tool_result"
      ? [{ role: "tool", tool_call_id: block.callId, content: block.content }]
      : [],
  );
  const text = textOf(message);
  return text ? [...results, { role: message.role, content: text }] : results;
}

function fromOpenAI(response: OpenAI.Chat.Completions.ChatCompletion): ModelResponse {
  const choice = response.choices[0];
  if (!choice) throw new Error("The model returned no answer");
  const { message, finish_reason } = choice;

  const calls = (message.tool_calls ?? []).flatMap((call): Block[] =>
    call.type === "function"
      ? [
          {
            type: "tool_call",
            id: call.id,
            name: call.function.name,
            input: parseArguments(call.function.arguments),
          },
        ]
      : [],
  );
  const text: Block[] = message.content ? [{ type: "text", text: message.content }] : [];
  const { usage } = response;
  return {
    message: { role: "assistant", blocks: [...text, ...calls], native: message },
    stop: stopFrom(finish_reason, calls.length > 0, Boolean(message.refusal)),
    usage: {
      inputTokens: usage?.prompt_tokens ?? 0,
      cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
      outputTokens: usage?.completion_tokens ?? 0,
    },
  };
}

function stopFrom(reason: string, hasCalls: boolean, refused: boolean): ModelResponse["stop"] {
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter" || refused) return "refused";
  // Some vendors say "stop" even when the message contains tool calls.
  return hasCalls ? "tool_calls" : "end";
}

/** Arguments arrive as text the model wrote. If it is not JSON, schema validation reports it. */
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return text;
  }
}
