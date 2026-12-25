import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import type { ModelAdapter } from "../../src/models/types.js";
import { nameOf } from "../../src/pipeline/review.js";
import { ProviderStore } from "../../src/team/provider-store.js";
import { EACH_OTHER, Team, type TeamOptions } from "../../src/team/team.js";
import { scriptedModel } from "../coordinator/helpers.js";
import { tempDir } from "../helpers.js";

/** A model that passes the test every model gets, and counts how often it was asked. */
function capable(id: string) {
  const { model, seen } = scriptedModel([[["report_ready", { word: "ready" }]], "Done"]);
  return { model: { ...model, id }, seen };
}

async function openTeam(
  options: Partial<TeamOptions> = {},
  directory?: string,
  env = { ANTHROPIC_API_KEY: "k" },
) {
  const repo = directory ?? (await tempDir());
  await mkdir(path.join(repo, ".dichestra"), { recursive: true });
  const providers = await ProviderStore.open({ directory: await tempDir(), env });
  const adapters = { claude: claudeCodeAdapter(), codex: codexAdapter() };
  const team = await Team.open(repo, { adapters, providers, ...options });
  return { repo, team, file: path.join(repo, ".dichestra", "team.json") };
}

it("gives a role only to a model that can call tools, and tests it once", async () => {
  const good = capable("own/good");
  const chatty = { ...scriptedModel(["Ready!"]).model, id: "own/chatty" };
  const models: Record<string, ModelAdapter> = { "own/good": good.model, "own/chatty": chatty };
  const { team, repo } = await openTeam({ createModel: (name) => models[name] });

  await expect(team.change({ planner: "own/chatty" })).rejects.toThrow("did not call a tool");
  expect(team.view().planner).toBe("anthropic/claude-opus-5-6");
  await team.change({ planner: "own/good" });
  await team.change({ reviewer: "own/good" });
  expect(good.seen).toHaveLength(2);
  const { model, reviewer } = team.members();
  expect([model.id, reviewer && nameOf(reviewer)]).toEqual(["own/good", "own/good"]);

  const later = await openTeam({}, repo);
  expect(later.team.view()).toMatchObject({ planner: "own/good", reviewer: "own/good" });
});

it("never leaves work without somebody to review it", async () => {
  const { team } = await openTeam();
  await expect(team.change({ agent: "codex", on: false })).rejects.toThrow(
    "Nobody would review the work of Claude Code",
  );
  await team.change({ reviewer: "codex" });
  await team.change({ agent: "codex", on: false });
  expect(Object.keys(team.members().agents)).toEqual(["claude"]);
  await expect(team.change({ reviewer: "claude" })).rejects.toThrow("Nobody would review");
  await expect(team.change({ reviewer: EACH_OTHER })).rejects.toThrow("Nobody would review");
  await expect(team.change({ agent: "claude", on: false })).rejects.toThrow("At least one agent");
});

it("does not save what was chosen for one time only", async () => {
  const overrides = [{ planner: "own/once" }, { agent: "claude", model: "opus" }];
  const createModel = (id: string) => capable(id).model;
  const { team, file } = await openTeam({ overrides, createModel });
  await team.change({ agent: "codex", model: "gpt-x" });
  expect(team.members().model.id).toBe("own/once");
  expect(team.agent("claude").model).toBe("opus");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    planner: "anthropic/claude-opus-5-6",
    reviewer: EACH_OTHER,
    agents: { claude: { on: true }, codex: { on: true, model: "gpt-x" } },
  });
});

it("plans with the sign-in of an agent if there is no key", async () => {
  const { team } = await openTeam({}, undefined, { ANTHROPIC_API_KEY: "" });
  expect(team.members().model.id).toBe("claude");
  const planning = (planner: string) =>
    openTeam({ overrides: [{ planner }, { budgetUsd: 1 }, { agent: "codex", model: "gpt-5" }] });
  expect((await planning("claude/opus")).team.members().model.id).toBe("claude/opus");
  expect((await planning("codex")).team.members().model.id).toBe("codex");
  expect((await planning("codex/gpt-secret")).team.view().problem).toContain("openai/gpt-secret");
  // It would become an option of the program.
  expect((await planning("claude/--debug")).team.view().problem).toContain(
    "not the name of a model",
  );
});

it("opens without a key, and says what is missing", async () => {
  const { team, repo, file } = await openTeam({ overrides: [{ planner: "deepseek/chat" }] });
  expect(team.view().problem).toContain("Set DEEPSEEK_API_KEY");
  await writeFile(file, "{");
  await expect(openTeam({}, repo)).rejects.toThrow("Correct or delete it");
});

it("does not promise to keep a budget without knowing every price", async () => {
  const createModel = (id: string) => capable(id).model;
  const { team, file } = await openTeam({ createModel });
  await team.change({ budgetUsd: 5 });
  await team.change({ backup: "openai/gpt-5" });
  expect(() => team.members()).toThrow("Codex does not say what it costs. Choose a model");
  await team.change({ agent: "codex", model: "gpt-5" });
  const { budget, backup } = team.members();
  expect([budget?.usd, backup?.id]).toEqual([5, "openai/gpt-5"]);
  expect(budget?.priceOf("openai/gpt-5")?.output).toBeGreaterThan(0);

  await team.change({ agent: "codex", easyModel: "gpt-secret" });
  expect(() => team.members()).toThrow("needs the price of openai/gpt-secret");
  await team.change({ agent: "codex", easyModel: null });
  await team.change({ backup: "own/new" });
  expect(() => team.members()).toThrow("needs the price of own/new");
  await team.change({ backup: null });
  await team.change({ budgetUsd: null });
  expect(team.members()).toMatchObject({ budget: undefined, backup: undefined });
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    planner: "anthropic/claude-opus-5-6",
    reviewer: EACH_OTHER,
    agents: { claude: { on: true }, codex: { on: true, model: "gpt-5" } },
  });
});
