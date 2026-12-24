import path from "node:path";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { ConflictError, InvalidRequestError, MemoryStore } from "../../src/memory/store.js";
import { tempDir } from "../helpers.js";

let store: MemoryStore;
beforeEach(() => {
  store = new MemoryStore(":memory:");
  return () => store.close();
});

describe("tasks", () => {
  it("refuses a write based on an old revision", () => {
    const { id, revision } = store.createTask("r1", "Build it", "claude");
    store.updateTask("r1", "claude", { id, revision, status: "in_progress", note: "started" });
    expect(() => store.updateTask("r1", "claude", { id, revision, status: "done" })).toThrow(
      ConflictError,
    );
    expect(store.listTasks("r1")).toMatchObject([
      { status: "in_progress", note: "started", revision: 2 },
    ]);
  });

  it("lets only the owner update a task", () => {
    const { id, revision } = store.createTask("r1", "Build it", "claude");
    expect(() => store.updateTask("r1", "codex", { id, revision, status: "done" })).toThrow(
      InvalidRequestError,
    );
  });

  it("keeps runs apart", () => {
    const { id, revision } = store.createTask("r1", "Build it", "claude");
    expect(store.listTasks("r2")).toEqual([]);
    expect(() => store.updateTask("r2", "claude", { id, revision, status: "done" })).toThrow(
      InvalidRequestError,
    );
  });
});

it("upgrades a database from the previous version and keeps its data", async () => {
  const file = path.join(await tempDir(), "memory.db");
  const current = new MemoryStore(file);
  current.addFact("r1", "claude", { content: "Ports start at 4000", source: "config.ts" });
  current.createTask("r1", "Build it", "claude");
  current.close();
  // Version 1 is the same, without this column.
  const old = new Database(file);
  old.exec("ALTER TABLE task DROP COLUMN owns");
  old.pragma("user_version = 1");
  old.close();

  const upgraded = new MemoryStore(file);
  expect(upgraded.searchFacts("ports")).toHaveLength(1);
  expect(upgraded.listTasks("r1")).toMatchObject([{ title: "Build it", owns: [] }]);
  expect(upgraded.createTask("r2", "More", "codex", ["src"]).owns).toEqual(["src"]);
  upgraded.close();
});

describe("facts", () => {
  const add = (content: string, supersedes?: number) =>
    store.addFact("r1", "claude", { content, source: "README.md", supersedes });

  it("finds facts by any word, in other forms too, best match first", () => {
    add("Dates are stored in UTC");
    add("Validation errors return status 422");
    add("Routes validate input with zod");
    expect(store.searchFacts("validating input").map((f) => f.id)).toEqual([3, 2]);
  });

  it("hides a fact once it is superseded", () => {
    add("Errors return 400");
    add("Errors return 422", 1);
    expect(store.searchFacts("errors").map((f) => f.id)).toEqual([2]);
  });

  it("refuses two replacements for one fact, and names the first", () => {
    add("Errors return 400");
    add("Errors return 422", 1);
    expect(() => add("Errors return 500", 1)).toThrow("Errors return 422");
    expect(store.searchFacts("")).toHaveLength(1);
  });

  it("treats search syntax as plain words", () => {
    add("Use the NEAR operator");
    for (const query of ['"', "a AND", "NEAR(", "col:x", "*", "-"]) {
      expect(() => store.searchFacts(query)).not.toThrow();
    }
  });

  it("survives a restart", async () => {
    const file = path.join(await tempDir(), "memory.db");
    const first = new MemoryStore(file);
    first.addFact("r1", "claude", { content: "Ports start at 4000", source: "config.ts" });
    first.close();
    const second = new MemoryStore(file);
    expect(second.searchFacts("ports")).toHaveLength(1);
    second.close();
  });
});

it("returns only newer messages, and the same ones when asked again", () => {
  const send = (summary: string) =>
    store.sendMessage("r1", "claude", { to: "codex", kind: "fyi", summary });
  const first = send("one");
  send("two");
  expect(store.readMessages("r1", "codex", first).map((m) => m.summary)).toEqual(["two"]);
  expect(store.readMessages("r1", "codex", first).map((m) => m.summary)).toEqual(["two"]);
  expect(store.readMessages("r1", "claude")).toEqual([]);
});
