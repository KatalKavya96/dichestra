import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { AgentOutcome } from "../agents/process.js";
import type { Agent } from "../agents/types.js";
import { BudgetSpent } from "../budget/budget.js";
import { runAgentWithin, type Spending } from "../budget/spending.js";
import { McpHttpServer } from "../mcp-http.js";
import {
  type Block,
  type Message,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  textOf,
} from "./types.js";

const SERVER = "dichestra";
/** The program waits while the user reads a plan and the agents work, so this is long. */
const OPEN_FOR_MS = 24 * 60 * 60_000;
/** But it may not think for this long without a word. */
const SILENCE_MS = 15 * 60_000;
/** The rest is for the agents and the reviews. */
const PART_OF_BUDGET = 0.25;

type ToolResult = Extract<Block, { type: "tool_result" }>;

/**
 * A model that is reached through the vendor's own program and its sign-in, so it works with
 * a subscription and without an API key. Dichestra never sees the sign-in.
 *
 * The program has a loop of its own, and here ours is in charge. So its tool calls come to
 * us over MCP, and each waits for its answer until our loop has it. To everyone else it looks
 * like any model API. The program gets no other tools, so it sees only what a model would.
 */
export function signedInModel(id: string, agent: Agent, spending?: Spending): ModelAdapter {
  /** By the vendor's version of our messages, which we make up here to find it again. */
  const open = new WeakMap<object, Conversation>();
  return {
    id,
    oneCallAtATime: true,
    within: (limits) => signedInModel(id, agent, limits),
    async complete(request) {
      const { native } = request.messages.findLast(({ role }) => role === "assistant") ?? {};
      let conversation = isObject(native) ? open.get(native) : undefined;
      if (conversation) conversation.answer(request.messages.at(-1)?.blocks ?? []);
      else {
        conversation = await Conversation.start(agent, request, spending);
        open.set(conversation.key, conversation);
      }
      return conversation.next();
    },
  };
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** One run of the program. It ends when the program does, or with the signal. */
class Conversation {
  readonly key = { conversation: randomUUID() };
  private readonly stop = new AbortController();
  /** What the program said and asked for since we last looked. */
  private news: Block[] = [];
  private readonly waiting = new Map<string, (result: CallToolResult) => void>();
  private outcome: AgentOutcome | undefined;
  private failure: unknown;
  private wake: () => void = () => {};

  private constructor(
    private readonly label: string,
    private readonly tools: Tool[],
    private readonly spending: Spending | undefined,
    private readonly signal: AbortSignal | undefined,
  ) {}

  static async start(
    agent: Agent,
    { system, messages, tools, signal }: ModelRequest,
    spending: Spending | undefined,
  ): Promise<Conversation> {
    signal?.throwIfAborted();
    const conversation = new Conversation(
      agent.adapter.label,
      tools.map(({ inputSchema, ...tool }) => ({
        ...tool,
        inputSchema: inputSchema as Tool["inputSchema"],
        // Claude Code would save a long answer to a file, and here it has no tool to read one.
        _meta: { "anthropic/maxResultSizeChars": 500_000 },
      })),
      spending,
      signal,
    );
    void conversation.run(agent, system, promptFrom(messages));
    return conversation;
  }

  answer(blocks: Block[]): void {
    const results = blocks.filter((block): block is ToolResult => block.type === "tool_result");
    for (const { callId, content, isError } of results) {
      this.waiting.get(callId)?.({ content: [{ type: "text", text: content }], isError });
      this.waiting.delete(callId);
    }
  }

  /** Waits until the program wants something from us, or is finished. */
  async next(): Promise<ModelResponse> {
    while (!this.outcome && !this.failure && !this.news.some(({ type }) => type === "tool_call")) {
      await this.change();
    }
    this.signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    const blocks = this.news;
    this.news = [];
    const message = { role: "assistant" as const, native: this.key };
    if (!this.outcome) {
      // The program says what it used only at the end.
      const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      return { message: { ...message, blocks }, stop: "tool_calls", usage };
    }
    const { status, text, limit, usage } = this.outcome;
    if (limit === "budget" && this.spending) throw new BudgetSpent(this.spending.budget.state);
    if (status !== "completed") throw new Error(`${this.label}: ${text}`);
    const said = blocks.filter(({ type }) => type === "text");
    return {
      message: { ...message, blocks: said.length > 0 ? said : [{ type: "text", text }] },
      stop: "end",
      usage: usage ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    };
  }

  private async change(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.wake = resolve;
    const silence = setTimeout(() => {
      this.failure = new Error(`${this.label} did nothing for ${SILENCE_MS / 60_000} minutes`);
      this.stop.abort();
      resolve();
    }, SILENCE_MS);
    await promise;
    clearTimeout(silence);
  }

  private add(block: Block): void {
    this.news.push(block);
    this.wake();
  }

  private async run(agent: Agent, instructions: string, prompt: string): Promise<void> {
    let server: McpHttpServer | undefined;
    let cwd: string | undefined;
    try {
      // Nothing is in here, so there is nothing to find for a program that looks around.
      cwd = await mkdtemp(path.join(tmpdir(), "dichestra-model-"));
      server = await McpHttpServer.start([SERVER], () => this.createMcp());
      const { spending, stop, signal } = this;
      const hold = spending?.budget.part(PART_OF_BUDGET);
      this.outcome = await runAgentWithin(
        agent,
        {
          ...{ prompt, cwd, instructions, readOnly: true },
          limits: { timeoutMs: OPEN_FOR_MS },
          mcp: { name: SERVER, timeoutMs: OPEN_FOR_MS, ...server.connection(SERVER) },
        },
        {
          signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
          onEvent: (event) => {
            if (event.type === "message") this.add({ type: "text", text: event.text });
            else this.wake();
          },
        },
        spending,
        hold,
      );
    } catch (error) {
      this.failure ??= error;
    } finally {
      this.wake();
      await server?.close();
      if (cwd) await rm(cwd, { recursive: true, force: true });
    }
  }

  private createMcp(): McpServer {
    const mcp = new McpServer({ name: SERVER, version: "0.11.0" }, { capabilities: { tools: {} } });
    // Our tools are described in JSON Schema, which only the server below it accepts.
    const { server } = mcp;
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: this.tools }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      const { promise, resolve } = Promise.withResolvers<CallToolResult>();
      const id = randomUUID();
      this.waiting.set(id, resolve);
      this.add({ type: "tool_call", id, name: params.name, input: params.arguments ?? {} });
      return promise;
    });
    return mcp;
  }
}

/** A program takes one prompt and no history. If another model began, it reads what happened. */
function promptFrom([first, ...others]: Message[]): string {
  const prompt = first ? textOf(first) : "";
  if (others.length === 0) return prompt;
  const history = others.map(({ role, blocks }) => JSON.stringify({ role, blocks }));
  return `${prompt}

Another model started on this and had to stop. Below is what it did so far, oldest first. Tool calls in it are done, so go on after the last result.

<so_far>
${history.join("\n")}
</so_far>`;
}
