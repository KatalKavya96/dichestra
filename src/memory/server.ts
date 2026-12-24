import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { redact } from "../redact.js";
import {
  ConflictError,
  type Fact,
  InvalidRequestError,
  MESSAGE_KINDS,
  type MemoryStore,
  type Message,
  TASK_STATUSES,
  type Task,
} from "./store.js";

/** Kept under the 60 seconds that Codex gives a tool call by default. */
export const MAX_WAIT_SECONDS = 45;

export type MemoryEvent =
  | { type: "task_updated"; task: Task }
  | { type: "fact_added"; fact: Fact }
  | { type: "message_sent"; to: string; message: Message };

export interface McpConnection {
  url: string;
  /** Identifies the thread, so an agent cannot write as someone else. */
  token: string;
}

export interface MemoryServerOptions {
  store: MemoryStore;
  runId: string;
  threads: string[];
  onEvent?: (thread: string, event: MemoryEvent) => void;
}

/**
 * Serves shared memory to the agents of one run over MCP, on this machine only. It
 * runs inside the harness, so there is one writer and every change is seen live.
 */
export class MemoryServer {
  private readonly tokens = new Map<string, string>();
  private readonly active: Set<string>;
  private readonly lastRead = new Map<string, number>();
  private readonly waiting = new Set<() => void>();
  private readonly http = createServer((req, res) => void this.handle(req, res));

  private constructor(private readonly options: MemoryServerOptions) {
    this.active = new Set(options.threads);
    for (const thread of options.threads) {
      this.tokens.set(randomBytes(32).toString("base64url"), thread);
    }
  }

  static async start(options: MemoryServerOptions): Promise<MemoryServer> {
    const server = new MemoryServer(options);
    server.http.listen(0, "127.0.0.1");
    await once(server.http, "listening");
    return server;
  }

  connection(thread: string): McpConnection {
    const token = [...this.tokens].find(([, id]) => id === thread)?.[0];
    if (!token) throw new Error(`Unknown thread ${thread}`);
    const { port } = this.http.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/mcp`, token };
  }

  /** Call when a thread's agent has exited, so that nobody waits for it. */
  finish(thread: string): void {
    this.active.delete(thread);
    this.wake();
  }

  /** How many messages the thread was sent but never read. */
  unread(thread: string): number {
    const { store, runId } = this.options;
    return store.readMessages(runId, thread, this.lastRead.get(thread) ?? 0).length;
  }

  async close(): Promise<void> {
    this.active.clear();
    this.wake();
    this.http.close();
    this.http.closeAllConnections();
    await once(this.http, "close");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const thread = this.tokens.get(token);
    if (!thread) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    try {
      // Stateless: each request stands alone, so there are no sessions to expire.
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      const mcp = this.createMcp(thread, res);
      await mcp.connect(transport as Parameters<McpServer["connect"]>[0]);
      res.once("close", () => void mcp.close());
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      res.end(error instanceof Error ? error.message : String(error));
    }
  }

  private createMcp(thread: string, res: ServerResponse): McpServer {
    const { store, runId, threads, onEvent } = this.options;
    const teammates = threads.filter((id) => id !== thread);
    const mcp = new McpServer({ name: "dichestra", version: "0.3.0" });

    mcp.registerTool(
      "board_read",
      {
        description: "Read the task board: every task in this run, its owner, status and revision.",
        annotations: { readOnlyHint: true },
      },
      () => answer({ tasks: store.listTasks(runId) }),
    );

    mcp.registerTool(
      "task_update",
      {
        description:
          "Update your own task. Give the revision you last read; if it is out of date, read the board again.",
        inputSchema: {
          id: z.number().int(),
          revision: z.number().int(),
          status: z.enum(TASK_STATUSES),
          note: z.string().max(1000).optional().describe("One or two sentences on where it stands"),
        },
      },
      (input) =>
        attempt(() => {
          const task = store.updateTask(runId, thread, {
            ...input,
            note: input.note === undefined ? undefined : redact(input.note),
          });
          onEvent?.(thread, { type: "task_updated", task });
          return { task };
        }),
    );

    mcp.registerTool(
      "fact_search",
      {
        description:
          "Search what this project already knows: decisions, conventions and findings from this run and earlier ones. Leave the query empty for the newest facts.",
        inputSchema: { query: z.string().default("") },
        annotations: { readOnlyHint: true },
      },
      ({ query }) => answer({ facts: store.searchFacts(query) }),
    );

    mcp.registerTool(
      "fact_add",
      {
        description:
          "Share a fact that others need and could not easily see for themselves, such as a decision and its reason, or an interface you settled on. One fact per call. To correct a fact, name the one you replace in `supersedes`.",
        inputSchema: {
          content: z.string().min(1).max(2000),
          source: z
            .string()
            .min(1)
            .max(500)
            .describe("Where to check it: a file, commit or command"),
          supersedes: z.number().int().optional(),
        },
      },
      (input) =>
        attempt(() => {
          const fact = store.addFact(runId, thread, {
            ...input,
            content: redact(input.content),
            source: redact(input.source),
          });
          onEvent?.(thread, { type: "fact_added", fact });
          return { fact };
        }),
    );

    // With no teammates there is nobody to write to.
    const [first, ...rest] = teammates;
    if (first === undefined) return mcp;

    mcp.registerTool(
      "message_send",
      {
        description:
          "Send a teammate a short message. Point to files and facts in `refs` rather than pasting them.",
        inputSchema: {
          to: z.enum([first, ...rest]),
          kind: z.enum(MESSAGE_KINDS),
          summary: z.string().min(1).max(2000),
          refs: z.array(z.string().max(500)).max(20).optional(),
        },
      },
      (input) =>
        attempt(() => {
          if (!this.active.has(input.to)) {
            throw new InvalidRequestError(
              `${input.to} has finished and will not read this. If it matters later, add it as a fact.`,
            );
          }
          const { to, kind, refs = [] } = input;
          const summary = redact(input.summary);
          const id = store.sendMessage(runId, thread, { to, kind, summary, refs });
          const message = { id, from: thread, kind, summary, refs };
          onEvent?.(thread, { type: "message_sent", to, message });
          this.wake();
          return { id };
        }),
    );

    mcp.registerTool(
      "message_read",
      {
        description: `Read messages sent to you. Pass the last id you have seen as \`after\` to get only newer ones. Set \`wait_seconds\` (up to ${MAX_WAIT_SECONDS}) to wait for one when you cannot go on without it.`,
        inputSchema: {
          after: z.number().int().min(0).default(0),
          wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(0),
        },
        annotations: { readOnlyHint: true },
      },
      async ({ after, wait_seconds }) => {
        const read = () => store.readMessages(runId, thread, after);
        const nobodyLeft = () => !teammates.some((id) => this.active.has(id));
        const deadline = Date.now() + wait_seconds * 1000;
        let messages = read();
        while (messages.length === 0 && Date.now() < deadline && !nobodyLeft() && !res.destroyed) {
          await this.nextChange(deadline - Date.now(), res);
          messages = read();
        }
        const last = messages.at(-1);
        if (last && !res.destroyed) {
          this.lastRead.set(thread, Math.max(last.id, this.lastRead.get(thread) ?? 0));
        }
        const working = teammates.filter((id) => this.active.has(id));
        return answer({ messages, teammates_still_working: working });
      },
    );
    return mcp;
  }

  private wake(): void {
    for (const resume of [...this.waiting]) resume();
  }

  /** Resolves on the next message or finished thread, on timeout, or if the caller hangs up. */
  private nextChange(timeoutMs: number, res: ServerResponse): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        res.off("close", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiting.add(done);
      res.once("close", done);
    });
  }
}

function answer(value: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** Conflicts and bad requests go back to the agent as text it can act on. */
function attempt(action: () => object) {
  try {
    return answer(action());
  } catch (error) {
    if (error instanceof ConflictError || error instanceof InvalidRequestError) {
      return { ...answer({ error: error.message }), isError: true };
    }
    throw error;
  }
}
