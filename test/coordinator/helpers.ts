import type { Block, Message, ModelAdapter, ModelResponse } from "../../src/models/types.js";

type Reply = string | [name: string, input: unknown][];

/** A model that gives fixed replies, and keeps a copy of what it was sent each time. */
export function scriptedModel(replies: (Reply | Partial<ModelResponse>)[]) {
  const seen: Message[][] = [];
  const model: ModelAdapter = {
    id: "test/scripted",
    async complete({ messages }) {
      const reply = replies[seen.length];
      seen.push(structuredClone(messages));
      if (reply === undefined) throw new Error("The script ran out of replies");
      const usage = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 };
      if (typeof reply === "string") {
        return {
          message: { role: "assistant", blocks: [{ type: "text", text: reply }] },
          stop: "end",
          usage,
        };
      }
      if (!Array.isArray(reply)) {
        return { message: { role: "assistant", blocks: [] }, stop: "end", usage, ...reply };
      }
      const blocks = reply.map(
        ([name, input], index): Block => ({
          type: "tool_call",
          id: `${seen.length}-${index}`,
          name,
          input,
        }),
      );
      return { message: { role: "assistant", blocks }, stop: "tool_calls", usage };
    },
  };
  /** The tool results the model was shown in its nth call. */
  const results = (call: number) =>
    (seen[call]?.at(-1)?.blocks ?? []).flatMap((block) =>
      block.type === "tool_result" ? [{ content: block.content, isError: block.isError }] : [],
    );
  return { model, seen, results };
}
