import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { PlanLimit } from "../agents/types.js";
import { defaultLineups } from "../eval/config.js";
import { explain } from "../models/explain.js";
import type { ProviderStore } from "../team/provider-store.js";
import { teamChange } from "../team/team.js";
import { type AccountOptions, accountsFor, type Reading } from "../usage/accounts.js";
import { AccountReader } from "../usage/reader.js";
import { excludeStateDir, STATE_DIR } from "../worktree.js";
import { Hub } from "./hub.js";
import { ChatSession, RequestError, type SessionOptions } from "./session.js";

const PAGE_DIR = fileURLToPath(new URL("../../dist/ui", import.meta.url));
const MAX_BODY = 1_000_000;
const HEARTBEAT_MS = 15_000;
const BATCH = 500;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const HEADERS = {
  // Models write part of what is shown. This stops their text from loading or sending
  // anything elsewhere, such as an image whose address carries your code.
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const goalBody = z.strictObject({ goal: z.string().trim().min(1).max(50_000) });
const auditBody = z.strictObject({ paths: z.array(z.string().min(1)).min(1).max(20) });
const planBody = z.strictObject({
  number: z.number().int(),
  decision: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("approve") }),
    z.strictObject({ type: z.literal("cancel") }),
    z.strictObject({ type: z.literal("change"), feedback: z.string().trim().min(1).max(20_000) }),
  ]),
});
const providerBody = z.strictObject({ provider: z.unknown(), untested: z.boolean().optional() });
const acceptBody = z.strictObject({ commit: z.string() });

export interface WebServerOptions extends SessionOptions {
  repo: string;
  /** 0 picks a free port. */
  port?: number;
  providers: ProviderStore;
  accounts?: Omit<AccountOptions, "claudeLimits" | "providers">;
}

/**
 * Serves the interface on this machine only. It can start agents and change your branch,
 * and any website you visit can send requests to a local port. So every request needs a
 * secret that only the printed link contains.
 */
export class WebServer {
  private readonly token = randomBytes(32).toString("base64url");
  private readonly closing = new AbortController();
  private readonly http: Server;

  private constructor(
    private readonly options: WebServerOptions,
    private readonly hub: Hub,
    private readonly session: ChatSession,
    private readonly accounts: AccountReader,
    private readonly pages: Map<string, { type: string; body: Buffer }>,
  ) {
    this.http = createServer((req, res) => void this.handle(req, res));
  }

  static async start(options: WebServerOptions): Promise<WebServer> {
    const { repo, port = 0, accounts, providers, team, limits, merge, baseRef } = options;
    await excludeStateDir(repo);
    const hub = await Hub.open(repo);
    const session = new ChatSession(repo, hub, { team, limits, merge: merge ?? false, baseRef });
    const claudeLimits = (): Reading | undefined => {
      const entry = hub.latest("plan_limits");
      return entry && { figures: (entry.data as { limits: PlanLimit[] }).limits, asOf: entry.at };
    };
    const reader = new AccountReader(() => {
      const known = providers.list().filter(({ id }) => team.providersInUse.includes(id));
      const inUse = known.map(({ id, name }) => ({ id, name, vendor: providers.isVendor(id) }));
      return accountsFor({ ...accounts, claudeLimits, providers: inUse });
    });
    const server = new WebServer(options, hub, session, reader, await loadPages());
    server.http.listen(port, "127.0.0.1");
    await once(server.http, "listening");
    return server;
  }

  /** The part after # is never sent to a server, so the secret stays out of logs. */
  get url(): string {
    return `${this.origin}/#${this.token}`;
  }

  private get origin(): string {
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await this.session.close();
    this.closing.abort();
    this.http.close();
    this.http.closeAllConnections();
    await once(this.http, "close");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    try {
      // A website can point its own name at 127.0.0.1. The browser then sends that name.
      if (req.headers.host !== new URL(this.origin).host) {
        res.writeHead(421).end();
        return;
      }
      const url = new URL(req.url ?? "/", this.origin);
      if (!url.pathname.startsWith("/api/")) {
        this.servePage(url.pathname, res);
        return;
      }
      if (!this.isAllowed(req)) {
        send(res, 401, { error: "Open the link that Dichestra printed in the terminal" });
        return;
      }
      await this.serveApi(req, res, url);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
      } else if (error instanceof RequestError) {
        send(res, error.status, { error: error.message });
      } else {
        send(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private isAllowed(req: IncomingMessage): boolean {
    const given = Buffer.from(req.headers.authorization ?? "");
    const wanted = Buffer.from(`Bearer ${this.token}`);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }

  private servePage(pathname: string, res: ServerResponse): void {
    const page = this.pages.get(pathname === "/" ? "/index.html" : pathname);
    if (page) res.writeHead(200, { "content-type": page.type }).end(page.body);
    else res.writeHead(404).end();
  }

  private async serveApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { session } = this;
    const { team, providers } = this.options;
    const [, , resource, id = "", action] = url.pathname.split("/").map(decodeURIComponent);
    switch (`${req.method} ${resource}${action ? `/${action}` : ""}`) {
      case "GET project": {
        send(res, 200, { name: path.basename(this.options.repo) });
        return;
      }
      case "GET team":
        send(res, 200, this.teamView());
        return;
      case "POST team": {
        const change = await readBody(req, teamChange);
        await explained(team.change(change));
        send(res, 200, this.teamView());
        return;
      }
      case "POST providers": {
        const { provider, untested } = await readBody(req, providerBody);
        await explained(providers.add(provider, untested));
        send(res, 200, this.teamView());
        return;
      }
      case "DELETE providers": {
        if (team.providersInUse.includes(id)) {
          throw new RequestError(409, "One of its models has a role. Give that to another first");
        }
        await providers.remove(id);
        send(res, 200, this.teamView());
        return;
      }
      case "GET providers/models":
        send(
          res,
          200,
          await explained(
            Promise.resolve(id).then((name) => providers.models(providers.get(name))),
          ),
        );
        return;
      case "GET events":
        await this.stream(res, url);
        return;
      case "POST goals":
        send(res, 202, session.startGoal((await readBody(req, goalBody)).goal));
        return;
      case "POST audits":
        send(res, 202, session.startAudit((await readBody(req, auditBody)).paths));
        return;
      case "GET evals": {
        const { lineups, tasks = [], repeat = 1, budgetUsd = 0 } = (await session.evals()) ?? {};
        const names = Object.keys(lineups ?? defaultLineups(this.options.team.lineup()));
        const ids = tasks.map(({ id }) => id);
        send(res, 200, { tasks: ids, lineups: names, repeat, budgetUsd });
        return;
      }
      case "POST evals":
        send(res, 202, await session.startEval());
        return;
      case "POST runs/plan": {
        const { number, decision } = await readBody(req, planBody);
        session.decidePlan(id, number, decision);
        break;
      }
      case "POST runs/accept":
        await session.accept(id, (await readBody(req, acceptBody)).commit);
        break;
      case "POST runs/cancel":
        session.cancel(id);
        break;
      case "GET runs/diff": {
        const patch = await session.diff(id, url.searchParams.get("thread") ?? "");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(patch);
        return;
      }
      case "GET runs/entry": {
        const entry = await this.hub.full(id, Number(url.searchParams.get("seq")));
        if (!entry) throw new RequestError(404, "The log no longer has this");
        send(res, 200, entry);
        return;
      }
      case "GET accounts":
        send(res, 200, id ? await this.accounts.read(id) : this.accounts.list());
        return;
      case "GET layout": {
        const saved = await readFile(this.layoutFile, "utf8").catch(() => "null");
        res.writeHead(200, { "content-type": "application/json" }).end(saved);
        return;
      }
      case "PUT layout":
        await writeFile(this.layoutFile, JSON.stringify(await readBody(req, z.looseObject({}))));
        break;
      default:
        throw new RequestError(404, "No such address");
    }
    res.writeHead(204).end();
  }

  private teamView() {
    const { team, providers } = this.options;
    return { ...team.view(), providers: providers.list() };
  }

  private get layoutFile(): string {
    return path.join(this.options.repo, STATE_DIR, "layout.json");
  }

  /**
   * Sends every entry after the browser's position, then new ones as they happen, one JSON
   * object per line. When the connection is full it waits instead of piling up entries.
   */
  private async stream(res: ServerResponse, url: URL): Promise<void> {
    const { hub } = this;
    const known = url.searchParams.get("boot") === hub.boot;
    let position = known ? Number(url.searchParams.get("after")) || 0 : 0;
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const signal = AbortSignal.any([gone.signal, this.closing.signal]);

    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write(`${JSON.stringify({ boot: hub.boot, position, behind: hub.length - position })}\n`);
    // Without this, neither side would notice a connection that died silently.
    const heartbeat = setInterval(() => res.write("\n"), HEARTBEAT_MS);
    try {
      while (!signal.aborted) {
        const entries = hub.slice(position, BATCH);
        if (entries.length === 0) {
          await hub.waitFor(position, signal);
          continue;
        }
        position += entries.length;
        const lines = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
        if (!res.write(lines)) await once(res, "drain", { signal }).catch(() => {});
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }
}

/** Whatever goes wrong here is for the user to read, such as a vendor's answer. */
async function explained<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new RequestError(409, explain(error));
  }
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new RequestError(400, "The request is too large");
    chunks.push(chunk);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "The request is not valid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new RequestError(400, z.prettifyError(parsed.error));
  return parsed.data;
}

/** Reads the built page once. Only these files can be requested, so no path can escape. */
async function loadPages() {
  const names = await readdir(PAGE_DIR, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = names.filter((entry) => entry.isFile());
  return new Map(
    await Promise.all(
      files.map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name);
        const address = `/${path.relative(PAGE_DIR, file).split(path.sep).join("/")}`;
        const type = TYPES[path.extname(file)] ?? "application/octet-stream";
        return [address, { type, body: await readFile(file) }] as const;
      }),
    ),
  );
}
