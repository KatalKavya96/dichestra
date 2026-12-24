import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentAdapter, AgentEvent, AgentJob, Usage } from "./types.js";

export type AgentStatus = "completed" | "failed" | "timed_out" | "cancelled";

export interface AgentOutcome {
  status: AgentStatus;
  /** The agent's final answer, or the reason it did not finish. */
  text: string;
  usage: Usage | null;
  costUsd: number | null;
  durationMs: number;
  /** The end of the agent's stderr. */
  stderr: string;
}

export interface RunAgentOptions {
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent, raw: unknown) => void;
  /** How long a process gets to exit after SIGTERM before SIGKILL. */
  killGraceMs?: number;
}

const STDERR_TAIL = 2_000;

/** Runs one agent to the end. Agent failures are returned as an outcome, not thrown. */
export async function runAgent(
  adapter: AgentAdapter,
  job: AgentJob,
  options: RunAgentOptions = {},
): Promise<AgentOutcome> {
  const startedAt = Date.now();
  const { signal, onEvent, killGraceMs = 5_000 } = options;
  let stderr = "";
  const finish = (status: AgentStatus, text: string, result?: ResultEvent): AgentOutcome => ({
    status,
    text,
    usage: result?.usage ?? null,
    costUsd: result?.costUsd ?? null,
    durationMs: Date.now() - startedAt,
    stderr: stderr.trim(),
  });
  if (signal?.aborted) return finish("cancelled", "Cancelled before it started");

  const parse = adapter.createParser();
  const { command, args, env = {} } = adapter.command(job);

  // `detached` makes the agent the leader of its own process group, so stopping it
  // also stops the shells and test runners it started.
  const child = spawn(command, args, {
    cwd: job.cwd,
    env: { ...withoutOurKey(process.env), ...env, ...bypassProxyLocally() },
    detached: true,
    stdio: "pipe",
  });

  let result: ResultEvent | undefined;
  let stopReason: "timed_out" | "cancelled" | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  const killGroup = (killSignal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, killSignal);
    } catch {
      // The group has already exited.
    }
  };
  const stop = (reason: "timed_out" | "cancelled") => {
    if (stopReason) return;
    stopReason = reason;
    killGroup("SIGTERM");
    killTimer = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
  };
  const onAbort = () => stop("cancelled");
  const timeout = setTimeout(() => stop("timed_out"), job.limits.timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });

  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });
  // An agent that exits early closes stdin. The exit code already reports that.
  child.stdin.on("error", () => {});
  child.stdin.end(job.prompt);

  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      onEvent?.({ type: "warning", message: "Output line was not JSON" }, line);
      return;
    }
    for (const event of parse(raw)) {
      if (event.type === "result") result = mergeResults(result, event);
      onEvent?.(event, raw);
    }
  });
  const linesDone = new Promise<void>((resolve) => lines.once("close", resolve));

  const exit = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    // Anything the agent left running would hold its ports, and could keep our end of
    // its output open forever. The group is ours alone, so clear it out.
    child.once("exit", () => killGroup("SIGKILL"));
    child.once("close", (code) => resolve({ code }));
  });
  clearTimeout(timeout);
  clearTimeout(killTimer);
  signal?.removeEventListener("abort", onAbort);

  if (exit.error) return finish("failed", startError(command, exit.error));
  await linesDone;

  if (stopReason === "timed_out") {
    return finish("timed_out", `Stopped after ${job.limits.timeoutMs / 1000}s`, result);
  }
  if (stopReason === "cancelled") return finish("cancelled", "Cancelled", result);
  if (result?.ok && exit.code === 0) return finish("completed", result.text, result);

  // CLIs print warnings first and the reason they gave up last.
  const reason = result && !result.ok ? result.text : stderr.trim().split("\n").at(-1);
  return finish("failed", reason || `Exited with code ${exit.code} and no result`, result);
}

type ResultEvent = Extract<AgentEvent, { type: "result" }>;

/** The last result decides the outcome, but usage adds up across turns. */
function mergeResults(previous: ResultEvent | undefined, next: ResultEvent): ResultEvent {
  if (!previous?.usage) return next;
  if (!next.usage) return { ...next, usage: previous.usage, costUsd: previous.costUsd };
  return {
    ...next,
    usage: {
      inputTokens: previous.usage.inputTokens + next.usage.inputTokens,
      cachedInputTokens: previous.usage.cachedInputTokens + next.usage.cachedInputTokens,
      outputTokens: previous.usage.outputTokens + next.usage.outputTokens,
    },
  };
}

function startError(command: string, error: Error): string {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    ? `Could not find "${command}". Is it installed and on your PATH?`
    : `Could not start "${command}": ${error.message}`;
}

/** The coordinator's API key is not for the agents, which use the user's own logins. */
function withoutOurKey({ DICHESTRA_API_KEY: _, ...env }: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env;
}

/** The memory server is on this machine, so a configured web proxy must not get its traffic. */
function bypassProxyLocally(): Record<string, string> {
  const current = process.env.NO_PROXY ?? process.env.no_proxy;
  const value = current ? `${current},127.0.0.1` : "127.0.0.1";
  return { NO_PROXY: value, no_proxy: value };
}
