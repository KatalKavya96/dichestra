import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, onTestFinished } from "vitest";
import { type MemoryEvent, MemoryServer } from "../../src/memory/server.js";
import { MemoryStore } from "../../src/memory/store.js";

async function setup(threads = ["claude", "codex"]) {
  const store = new MemoryStore(":memory:");
  const events: [string, MemoryEvent["type"]][] = [];
  const server = await MemoryServer.start({
    store,
    runId: "r1",
    threads,
    onEvent: (thread, event) => events.push([thread, event.type]),
  });
  onTestFinished(async () => {
    await server.close();
    store.close();
  });

  const connect = async (thread: string) => {
    const { url, token } = server.connection(thread);
    const client = new Client({ name: "test", version: "1" });
    const headers = { Authorization: `Bearer ${token}` };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }) as Parameters<
        Client["connect"]
      >[0],
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const [content] = result.content as { text: string }[];
      return { ...JSON.parse(content?.text ?? "{}"), isError: result.isError ?? false };
    };
    return { client, call };
  };
  return { server, store, events, connect };
}

it("turns away callers without a valid token", async () => {
  const { server } = await setup();
  const { url } = server.connection("claude");
  for (const headers of [{}, { authorization: "Bearer nope" }]) {
    expect((await fetch(url, { method: "POST", headers, body: "{}" })).status).toBe(401);
  }
});

it("records who wrote from the token, not from what the caller says", async () => {
  const { connect, store, events } = await setup();
  const { call } = await connect("codex");
  await call("fact_add", { content: "x", source: "y", author: "claude" });
  expect(store.searchFacts("")).toMatchObject([{ author: "codex" }]);
  expect(events).toEqual([["codex", "fact_added"]]);
});

it("removes secrets before storing what an agent shares", async () => {
  const { connect, store } = await setup();
  const { call } = await connect("claude");
  const key = `sk-ant-${"a".repeat(30)}`;
  await call("fact_add", { content: `The key is ${key}`, source: "config" });
  await call("message_send", { to: "codex", kind: "fyi", summary: `Use ${key}` });
  expect(JSON.stringify([store.searchFacts(""), store.readMessages("r1", "codex")])).not.toContain(
    key,
  );
});

it("tells the agent about a conflict so that it can retry", async () => {
  const { connect, store } = await setup();
  store.createTask("r1", "Build it", "claude");
  const { call } = await connect("claude");
  await call("task_update", { id: 1, revision: 1, status: "in_progress" });
  const stale = await call("task_update", { id: 1, revision: 1, status: "done" });
  expect(stale).toMatchObject({ isError: true, error: expect.stringContaining("revision 2") });
});

it("wakes a waiting reader as soon as a message arrives", async () => {
  const { connect } = await setup();
  const [claude, codex] = [await connect("claude"), await connect("codex")];
  const startedAt = Date.now();
  const waiting = codex.call("message_read", { wait_seconds: 20 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await claude.call("message_send", { to: "codex", kind: "fyi", summary: "ready" });
  expect(await waiting).toMatchObject({ messages: [{ from: "claude", summary: "ready" }] });
  expect(Date.now() - startedAt).toBeLessThan(5_000);
});

it("stops waiting when every teammate has finished", async () => {
  const { server, connect } = await setup();
  const { call } = await connect("codex");
  const waiting = call("message_read", { wait_seconds: 20 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  server.finish("claude");
  expect(await waiting).toMatchObject({ messages: [], teammates_still_working: [] });
});

it("gives up waiting after the time asked for", async () => {
  const { connect } = await setup();
  const { call } = await connect("codex");
  expect(await call("message_read", { wait_seconds: 0.2 })).toMatchObject({
    messages: [],
    teammates_still_working: ["claude"],
  });
});

it("refuses a message to a teammate who has finished", async () => {
  const { server, connect } = await setup();
  server.finish("codex");
  const { call } = await connect("claude");
  const sent = await call("message_send", { to: "codex", kind: "fyi", summary: "hi" });
  expect(sent).toMatchObject({ isError: true, error: expect.stringContaining("finished") });
});

it("counts messages that were never read", async () => {
  const { server, connect } = await setup();
  const [claude, codex] = [await connect("claude"), await connect("codex")];
  await claude.call("message_send", { to: "codex", kind: "fyi", summary: "one" });
  expect(server.unread("codex")).toBe(1);
  await codex.call("message_read");
  expect(server.unread("codex")).toBe(0);
});

it("leaves out the message tools when an agent works alone", async () => {
  const { connect } = await setup(["claude"]);
  const { tools } = await (await connect("claude")).client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    "board_read",
    "task_update",
    "fact_search",
    "fact_add",
  ]);
});
