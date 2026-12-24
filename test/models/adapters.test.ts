import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import { adapterFor, modelsOf, type Provider } from "../../src/models/providers.js";
import type { Message, ModelAdapter } from "../../src/models/types.js";

interface Received {
  headers: Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: whatever the SDK sent
  body: any;
}

/** A vendor's API that gives one fixed answer, reached through the vendor's real SDK. */
async function fakeApi(contentType: string, answer: string) {
  const received: Received[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push({ headers: req.headers, body: JSON.parse(body || "null") });
    res.writeHead(200, { "content-type": contentType }).end(answer);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  return { received, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** Calls the model, then again with its answer and a tool result, as the loop does. */
async function twoSteps(model: ModelAdapter) {
  const tools = [{ name: "add", description: "Adds", inputSchema: { type: "object" } }];
  const messages: Message[] = [{ role: "user", blocks: [{ type: "text", text: "go" }] }];
  const first = await model.complete({ system: "be brief", messages, tools });
  const result = { type: "tool_result", callId: "c1", content: "3", isError: false } as const;
  messages.push(first.message, { role: "user", blocks: [result] });
  await model.complete({ system: "be brief", messages, tools });
  return first;
}

const at = (protocol: Provider["protocol"], baseURL: string, keyVariable?: string): Provider => ({
  ...{ id: "own", name: "Own", protocol, baseURL, keyVariable },
});
const env = { OWN_KEY: "k" };

const usage = { inputTokens: 100, cachedInputTokens: 70, outputTokens: 5 };
const call = { type: "tool_call", id: "c1", name: "add", input: { a: 1 } };

it("speaks Anthropic's protocol, and returns signed thinking unchanged", async () => {
  const thinking = { type: "thinking", thinking: "", signature: "signed" };
  const events = [
    {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "x",
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 70,
          output_tokens: 1,
        },
      },
    },
    { type: "content_block_start", index: 0, content_block: { ...thinking, signature: "" } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "signed" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "c1", name: "add", input: {} },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"a":1}' },
    },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  const stream = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const { received, baseURL } = await fakeApi("text/event-stream", stream);
  const model = adapterFor(at("anthropic", baseURL, "OWN_KEY"), "claude-opus-5-6", env);

  expect(await twoSteps(model)).toMatchObject({
    stop: "tool_calls",
    usage,
    message: { blocks: [call] },
  });
  expect(received[0]?.headers.authorization).toBe("Bearer k");
  expect(received[1]?.body.messages).toMatchObject([
    { role: "user" },
    { role: "assistant", content: [thinking, { type: "tool_use", id: "c1", input: { a: 1 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "3" }] },
  ]);
});

it("speaks OpenAI's protocol, and returns a vendor's extra fields unchanged", async () => {
  const message = {
    role: "assistant",
    content: null,
    reasoning_content: "hmm",
    tool_calls: [{ id: "c1", type: "function", function: { name: "add", arguments: '{"a":1}' } }],
  };
  const answer = {
    choices: [{ index: 0, finish_reason: "tool_calls", message }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 70 },
    },
  };
  const { received, baseURL } = await fakeApi("application/json", JSON.stringify(answer));
  const model = adapterFor(at("openai", baseURL, "OWN_KEY"), "some-model", env);

  expect(await twoSteps(model)).toMatchObject({
    stop: "tool_calls",
    usage,
    message: { blocks: [call] },
  });
  expect(received[0]?.headers.authorization).toBe("Bearer k");
  expect(received[1]?.body.messages).toEqual([
    { role: "system", content: "be brief" },
    { role: "user", content: "go" },
    message,
    { role: "tool", tool_call_id: "c1", content: "3" },
  ]);
});

it("does not send a vendor's key to another address", async () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY"]) {
    vi.stubEnv(name, "real");
  }
  vi.stubEnv("OPENAI_ORG_ID", "real");
  onTestFinished(() => void vi.unstubAllEnvs());
  const { received, baseURL } = await fakeApi("application/json", "{}");
  for (const protocol of ["openai", "anthropic"] as const) {
    const model = adapterFor(at(protocol, baseURL), "local", process.env);
    // The answer is useless on purpose. Only the request matters here.
    await model.complete({ system: "", messages: [], tools: [] }).catch(() => {});
  }
  expect(received).toHaveLength(2);
  expect(JSON.stringify(received.map(({ headers }) => headers))).not.toContain("real");
});

it("lists models, with how much they can read where the vendor says so", async () => {
  const { signal } = new AbortController();
  const openai = await fakeApi(
    "application/json",
    JSON.stringify({
      object: "list",
      data: [{ id: "a", context_length: 1000 }, { id: "b", max_model_len: 2000 }, { id: "c" }],
    }),
  );
  expect(await modelsOf(at("openai", openai.baseURL), {}, signal)).toEqual([
    { id: "a", contextTokens: 1000 },
    { id: "b", contextTokens: 2000 },
    { id: "c" },
  ]);
  const anthropic = await fakeApi(
    "application/json",
    JSON.stringify({ data: [{ id: "d", max_input_tokens: 3000 }], has_more: false }),
  );
  expect(await modelsOf(at("anthropic", anthropic.baseURL), {}, signal)).toEqual([
    { id: "d", contextTokens: 3000 },
  ]);
});
