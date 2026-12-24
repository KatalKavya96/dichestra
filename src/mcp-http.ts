import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface McpConnection {
  url: string;
  /** Identifies the client, so an agent cannot act as someone else. */
  token: string;
}

/** Gives each client its own tools. `res` closes if the client hangs up. */
export type McpFactory = (client: string, res: ServerResponse) => McpServer;

/** Serves MCP tools to a fixed set of clients, on this machine only. */
export class McpHttpServer {
  private readonly tokens = new Map<string, string>();
  private readonly http = createServer((req, res) => void this.handle(req, res));

  private constructor(
    clients: string[],
    private readonly createMcp: McpFactory,
  ) {
    for (const client of clients) this.tokens.set(randomBytes(32).toString("base64url"), client);
  }

  static async start(clients: string[], createMcp: McpFactory): Promise<McpHttpServer> {
    const server = new McpHttpServer(clients, createMcp);
    server.http.listen(0, "127.0.0.1");
    await once(server.http, "listening");
    return server;
  }

  connection(client: string): McpConnection {
    const token = [...this.tokens].find(([, id]) => id === client)?.[0];
    if (!token) throw new Error(`Unknown client ${client}`);
    const { port } = this.http.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/mcp`, token };
  }

  async close(): Promise<void> {
    this.http.close();
    this.http.closeAllConnections();
    await once(this.http, "close");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const client = this.tokens.get(token);
    if (!client) {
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
      const mcp = this.createMcp(client, res);
      await mcp.connect(transport as Parameters<McpServer["connect"]>[0]);
      res.once("close", () => void mcp.close());
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      res.end(error instanceof Error ? error.message : String(error));
    }
  }
}
