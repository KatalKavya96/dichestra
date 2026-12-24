import { onTestFinished } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import type { ModelAdapter } from "../../src/models/types.js";
import { WebServer } from "../../src/web/server.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempRepo } from "../helpers.js";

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

export async function startServer(model: ModelAdapter, repo?: string) {
  const cwd = repo ?? (await tempRepo());
  const server = await WebServer.start({
    repo: cwd,
    model,
    agents: {
      claude: { adapter: claudeCodeAdapter(FAKE_AGENT) },
      codex: { adapter: codexAdapter(FAKE_AGENT) },
    },
    limits: { timeoutMs: 10_000 },
    merge: true,
    accounts: { provider: "test", codexBinary: FAKE_AGENT },
  });
  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= server.close();
    return closed;
  };
  onTestFinished(close);
  return { repo: cwd, server, close };
}
