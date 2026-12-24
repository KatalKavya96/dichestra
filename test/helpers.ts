import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { git } from "../src/git.js";

export const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

export async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "dichestra-test-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function tempRepo(): Promise<string> {
  const dir = await tempDir();
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "test"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(dir, "app.txt"), "one\n");
  await writeFile(path.join(dir, "old.txt"), "old\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-qm", "init"]);
  return dir;
}

export const claudeResult = (overrides: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Done",
  total_cost_usd: 0.02,
  usage: {
    input_tokens: 10,
    cache_creation_input_tokens: 20,
    cache_read_input_tokens: 70,
    output_tokens: 5,
  },
  ...overrides,
});

export const codexTurn = {
  type: "turn.completed",
  usage: { input_tokens: 100, cached_input_tokens: 70, output_tokens: 5 },
};
