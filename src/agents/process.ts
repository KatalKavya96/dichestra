import { childEnv, runGroup, startError } from "../process-group.js";
import type { AgentAdapter, AgentEvent, AgentJob, ResultEvent, Usage } from "./types.js";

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
  /** Set if it stopped at a limit that we gave it. Another agent would not get further. */
  limit?: "budget" | "turns";
}

export interface RunAgentOptions {
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent, raw: unknown) => void;
  /** Added to the agent's environment. */
  env?: Record<string, string>;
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
  const { signal, onEvent, killGraceMs } = options;
  let stderr = "";
  const finish = (status: AgentStatus, text: string, result?: ResultEvent): AgentOutcome => ({
    status,
    text,
    usage: result?.usage ?? null,
    costUsd: result?.costUsd ?? null,
    durationMs: Date.now() - startedAt,
    stderr: stderr.trim(),
    ...(result?.limit ? { limit: result.limit } : {}),
  });
  if (signal?.aborted) return finish("cancelled", "Cancelled before it started");

  const parse = adapter.createParser();
  const { command, args, env = {} } = adapter.command(job);

  let result: ResultEvent | undefined;
  const exit = await runGroup(command, args, {
    cwd: job.cwd,
    env: { ...childEnv(), ...options.env, ...env, ...bypassProxyLocally() },
    input: job.prompt,
    timeoutMs: job.limits.timeoutMs,
    signal,
    killGraceMs,
    onStderr(chunk) {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    },
    onLine(line) {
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
    },
  });

  if (exit.error) return finish("failed", startError(command, exit.error));
  if (exit.stopped === "timed_out") {
    return finish("timed_out", `Stopped after ${job.limits.timeoutMs / 1000}s`, result);
  }
  if (exit.stopped === "cancelled") return finish("cancelled", "Cancelled", result);
  if (result?.ok && exit.code === 0) return finish("completed", result.text, result);

  // CLIs print warnings first and the reason they gave up last.
  const reason = result && !result.ok ? result.text : stderr.trim().split("\n").at(-1);
  return finish("failed", reason || `Exited with code ${exit.code} and no result`, result);
}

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

/** The memory server is on this machine, so a configured web proxy must not get its traffic. */
function bypassProxyLocally(): Record<string, string> {
  const current = process.env.NO_PROXY ?? process.env.no_proxy;
  const value = current ? `${current},127.0.0.1` : "127.0.0.1";
  return { NO_PROXY: value, no_proxy: value };
}
