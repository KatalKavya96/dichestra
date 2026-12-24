import { onTestFinished } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import type { ModelAdapter } from "../../src/models/types.js";
import { ProviderStore } from "../../src/team/provider-store.js";
import { Team } from "../../src/team/team.js";
import { WebServer } from "../../src/web/server.js";
import { excludeStateDir } from "../../src/worktree.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempDir, tempRepo } from "../helpers.js";

const task = (id: string, agent: string, title: string, script: object) => ({
  ...{ id, agent, title, owns: [`${id}.txt`], done_when: "It works" },
  goal: JSON.stringify(script),
});

export const PLAN = {
  summary: "Build the API and describe it",
  tasks: [
    task("api", "claude", "Add the endpoint", {
      write: { "api.txt": "GET /health\n" },
      emit: [
        { type: "assistant", message: { content: [{ type: "text", text: "Adding the route" }] } },
        claudeResult(),
      ],
    }),
    task("docs", "codex", "Describe the endpoint", {
      write: { "docs.txt": "Health\n" },
      emit: [codexTurn],
    }),
  ],
};

export async function startServer(
  model: ModelAdapter | ((name: string) => ModelAdapter | undefined),
  repo?: string,
) {
  const cwd = repo ?? (await tempRepo());
  await excludeStateDir(cwd);
  const providers = await ProviderStore.open({ directory: await tempDir(), env: {} });
  const createModel = typeof model === "function" ? model : () => model;
  const team = await Team.open(cwd, {
    adapters: { claude: claudeCodeAdapter(FAKE_AGENT), codex: codexAdapter(FAKE_AGENT) },
    ...{ providers, createModel },
  });
  const server = await WebServer.start({
    repo: cwd,
    team,
    providers,
    limits: { timeoutMs: 10_000 },
    merge: true,
    accounts: { codexBinary: FAKE_AGENT },
  });
  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= server.close();
    return closed;
  };
  onTestFinished(close);
  return { repo: cwd, server, close };
}
