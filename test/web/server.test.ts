import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { git } from "../../src/git.js";
import type { HubEntry } from "../../src/web/hub.js";
import type { WebServer } from "../../src/web/server.js";
import { scriptedModel } from "../coordinator/helpers.js";
import { PLAN, startServer } from "./helpers.js";

function client(server: WebServer) {
  const [origin, token] = server.url.split("/#");
  const headers = { authorization: `Bearer ${token}` };
  const call = async (method: string, where: string, body?: object) => {
    const init = body ? { body: JSON.stringify(body) } : {};
    const response = await fetch(`${origin}/api/${where}`, { method, headers, ...init });
    const text = await response.text();
    return { status: response.status, text };
  };
  /** Reads the log from a position until an entry of this type, or for this many entries. */
  const read = async (until: string | number, query = "") => {
    const controller = new AbortController();
    const { signal } = controller;
    const response = await fetch(`${origin}/api/events${query}`, { headers, signal });
    const entries: HubEntry[] = [];
    let hello: { boot: string; position: number } | undefined;
    let rest = "";
    const decoder = new TextDecoder();
    const finished = () =>
      typeof until === "number"
        ? entries.length >= until
        : entries.some(({ type }) => type === until);
    for await (const chunk of response.body ?? []) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) {
        if (hello) entries.push(JSON.parse(line));
        else hello = JSON.parse(line);
      }
      if (finished()) break;
    }
    controller.abort();
    return { hello, entries };
  };
  return { origin: origin as string, headers, call, read };
}

const planned = () => scriptedModel([[["submit_plan", PLAN]], "Both parts are ready."]);

it("takes a goal from the first message to the user's branch", async () => {
  const { server, repo } = await startServer(planned().model);
  const { call, read } = client(server);
  const { runId } = JSON.parse((await call("POST", "goals", { goal: "Add health" })).text);
  expect((await call("POST", "goals", { goal: "Another" })).status).toBe(409);
  await read("plan_submitted");

  const approve = (number: number) =>
    call("POST", `runs/${runId}/plan`, { number, decision: { type: "approve" } });
  // A tab that still shows another plan must not approve this one.
  expect((await approve(2)).status).toBe(409);
  expect((await approve(1)).status).toBe(204);

  const { entries } = await read("finished");
  const merge = entries.find(({ type }) => type === "merge_finished");
  // Compared as a whole, so that a failure shows the reason.
  expect(merge?.data).toMatchObject({
    verdicts: ["api", "docs"].map((id) => ({ id, status: "merged", reason: "" })),
  });
  const { commit } = (merge as { data: { result: { commit: string } } }).data.result;
  expect((await call("GET", `runs/${runId}/diff?thread=api`)).text).toContain("+GET /health");
  expect((await call("GET", `runs/${runId}/diff?thread=integration`)).text).toContain("+Health");
  await expect(readFile(path.join(repo, "api.txt"))).rejects.toThrow();

  expect((await call("POST", `runs/${runId}/accept`, { commit: "other" })).status).toBe(409);
  expect((await call("POST", `runs/${runId}/accept`, { commit })).status).toBe(204);
  expect(await readFile(path.join(repo, "api.txt"), "utf8")).toBe("GET /health\n");
  expect((await read("accepted")).entries.at(-1)).toMatchObject({ data: { branch: "main" } });
});

it("lets nobody in without the secret from the link", async () => {
  const { server } = await startServer(planned().model);
  const { origin, headers } = client(server);
  expect((await fetch(`${origin}/api/project`)).status).toBe(401);
  expect(
    (await fetch(`${origin}/api/project`, { headers: { authorization: "Bearer x" } })).status,
  ).toBe(401);

  // What a browser sends when a website's own name points at this machine.
  const status = await new Promise((resolve) => {
    const options = { headers: { ...headers, host: "evil.example" } };
    httpRequest(`${origin}/api/project`, options, (res) => resolve(res.statusCode)).end();
  });
  expect(status).toBe(421);
});

it("serves only its own files and only diffs of known runs", async () => {
  const { server } = await startServer(planned().model);
  const { origin, call } = client(server);
  expect(await (await fetch(origin)).text()).toContain('id="root"');
  expect((await fetch(`${origin}/..%2f..%2fpackage.json`)).status).toBe(404);
  expect((await call("GET", "runs/..%2f..%2f/diff?thread=x")).status).toBe(404);
});

it("goes on where a lost connection stopped, without gaps or repeats", async () => {
  const { server } = await startServer(scriptedModel(["It uses Express."]).model);
  const { call, read } = client(server);
  await call("POST", "goals", { goal: "What is this?" });
  const { hello, entries } = await read("finished");
  const rest = await read(1, `?boot=${hello?.boot}&after=2`);
  expect(rest.hello?.position).toBe(2);
  expect(rest.entries).toEqual(entries.slice(2));
  // Positions from before a restart mean nothing, so everything is sent again.
  expect((await read(entries.length, "?boot=old&after=2")).entries).toEqual(entries);
});

it("streams entries without their bulk, and gives the whole entry when asked", async () => {
  const { model } = scriptedModel([[["read_file", { path: "app.txt" }]], "It says one."]);
  const { server } = await startServer(model);
  const { call, read } = client(server);
  const { runId } = JSON.parse((await call("POST", "goals", { goal: "Read it" })).text);
  const { entries } = await read("finished");
  const result = entries.find(({ type }) => type === "tool_result") as HubEntry;
  expect(result.data).not.toHaveProperty("output");
  const full = await call("GET", `runs/${runId}/entry?seq=${result.seq}`);
  expect(JSON.parse(full.text)).toMatchObject({ data: { ok: true, output: expect.any(String) } });
  expect(JSON.parse(full.text).data.output).toContain("one");
  expect((await call("GET", `runs/${runId}/entry?seq=999`)).status).toBe(404);
  expect((await call("GET", "runs/..%2f..%2f/entry?seq=0")).status).toBe(404);
});

it("remembers the conversation after a restart", async () => {
  const first = await startServer(scriptedModel(["It uses Express."]).model);
  const before = client(first.server);
  await before.call("POST", "goals", { goal: "What is this?" });
  await before.read("finished");
  await first.close();

  const { model, seen } = scriptedModel(["Because it is small."]);
  const second = await startServer(model, first.repo);
  const after = client(second.server);
  expect((await after.read("finished")).entries[0]).toMatchObject({ type: "goal" });
  await after.call("POST", "goals", { goal: "Why?" });
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(JSON.stringify(seen[0])).toContain("It uses Express.");
});

it("stops a goal that waits for approval, and then takes the next one", async () => {
  const { model } = scriptedModel([[["submit_plan", PLAN]], "Hello"]);
  const { server, repo } = await startServer(model);
  const { call, read } = client(server);
  const { runId } = JSON.parse((await call("POST", "goals", { goal: "A" })).text);
  await read("plan_submitted");
  await call("POST", `runs/${runId}/cancel`);
  expect((await read("finished")).entries.at(-1)).toMatchObject({ data: { status: "cancelled" } });
  expect((await call("POST", "goals", { goal: "B" })).status).toBe(202);
  expect(await git(repo, ["branch", "--list", "dx/*"])).toBe("");
});

it("shows why a goal could not start", async () => {
  const { server, repo } = await startServer(planned().model);
  await git(repo, ["update-ref", "-d", "HEAD"]);
  const { call, read } = client(server);
  await call("POST", "goals", { goal: "A" });
  expect((await read("finished")).entries.at(-1)).toMatchObject({
    data: { status: "failed", error: expect.stringContaining("not a commit") },
  });
});
