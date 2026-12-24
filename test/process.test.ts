import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { claudeCodeAdapter } from "../src/agents/claude-code.js";
import { codexAdapter } from "../src/agents/codex.js";
import { runAgent } from "../src/agents/process.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const claude = claudeCodeAdapter(FAKE_AGENT);

async function job(script: object, timeoutMs = 10_000) {
  return { prompt: JSON.stringify(script), cwd: await tempDir(), limits: { timeoutMs } };
}

/** Zombies count as dead: they have exited, and some containers never reap them. */
async function childIsRunning(cwd: string): Promise<boolean> {
  const pid = await readFile(path.join(cwd, "child.pid"), "utf8");
  const { stdout } = await execFileAsync("ps", ["-o", "stat=", "-p", pid]).catch(() => ({
    stdout: "",
  }));
  return stdout.trim() !== "" && !stdout.trim().startsWith("Z");
}

it("returns the result, usage and cost", async () => {
  const outcome = await runAgent(claude, await job({ emit: [claudeResult()] }));
  expect(outcome).toMatchObject({ status: "completed", text: "Done", costUsd: 0.02 });
});

it("fails when the exit code is not zero, even with a good result", async () => {
  const outcome = await runAgent(claude, await job({ emit: [claudeResult()], exit: 1 }));
  expect(outcome.status).toBe("failed");
});

it("fails when the agent exits cleanly without a result", async () => {
  expect((await runAgent(claude, await job({}))).status).toBe("failed");
});

it("gives the last line of stderr as the reason when there is no result", async () => {
  const outcome = await runAgent(
    claude,
    await job({ stderr: "WARNING: odd path\nNot logged in", exit: 1 }),
  );
  expect(outcome).toMatchObject({
    status: "failed",
    text: "Not logged in",
    stderr: "WARNING: odd path\nNot logged in",
  });
});

it("keeps going after a line that is not JSON", async () => {
  const outcome = await runAgent(claude, await job({ emit: ["oops {", claudeResult()] }));
  expect(outcome.status).toBe("completed");
});

it("adds up usage across turns", async () => {
  const outcome = await runAgent(
    codexAdapter(FAKE_AGENT),
    await job({ emit: [codexTurn, codexTurn] }),
  );
  expect(outcome.usage).toEqual({ inputTokens: 200, cachedInputTokens: 140, outputTokens: 10 });
});

it("explains a missing program", async () => {
  const outcome = await runAgent(claudeCodeAdapter("no-such-agent"), await job({}));
  expect(outcome).toMatchObject({ status: "failed" });
  expect(outcome.text).toContain("no-such-agent");
});

it("kills the whole process group on timeout, including a stubborn child", async () => {
  const hanging = await job({ hang: true }, 1_500);
  const outcome = await runAgent(claude, hanging, { killGraceMs: 200 });
  expect(outcome.status).toBe("timed_out");
  await expect.poll(() => childIsRunning(hanging.cwd)).toBe(false);
});

it("cleans up processes the agent left behind", async () => {
  const leaky = await job({ emit: [claudeResult()], child: true });
  expect((await runAgent(claude, leaky)).status).toBe("completed");
  await expect.poll(() => childIsRunning(leaky.cwd)).toBe(false);
});

it("stops when cancelled", async () => {
  const controller = new AbortController();
  const outcome = await runAgent(
    claude,
    await job({
      emit: [{ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }],
      hang: true,
    }),
    {
      signal: controller.signal,
      killGraceMs: 200,
      onEvent: () => controller.abort(),
    },
  );
  expect(outcome.status).toBe("cancelled");
});
