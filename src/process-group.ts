import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface GroupOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** How long a process gets to exit after SIGTERM before SIGKILL. */
  killGraceMs?: number | undefined;
  /** Called for each line of stdout. */
  onLine: (line: string) => void;
  onStderr: (chunk: string) => void;
}

export interface GroupExit {
  code: number | null;
  /** Set when we stopped it. */
  stopped?: "timed_out" | "cancelled";
  /** Set when it could not be started. */
  error?: Error;
}

/** Runs a program in its own process group and leaves nothing of it running afterwards. */
export async function runGroup(
  command: string,
  args: string[],
  options: GroupOptions,
): Promise<GroupExit> {
  const { cwd, env, input = "", timeoutMs, signal, killGraceMs = 5_000 } = options;

  // `detached` makes the program the leader of its own process group, so stopping it
  // also stops the shells and test runners it started.
  const child = spawn(command, args, { cwd, env, detached: true, stdio: "pipe" });

  let stopped: GroupExit["stopped"];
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
    if (stopped) return;
    stopped = reason;
    killGroup("SIGTERM");
    killTimer = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
  };
  const onAbort = () => stop("cancelled");
  const timeout = setTimeout(() => stop("timed_out"), timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });

  child.stderr.setEncoding("utf8").on("data", options.onStderr);
  // A program that exits early closes stdin. The exit code already reports that.
  child.stdin.on("error", () => {});
  child.stdin.end(input);

  const lines = createInterface({ input: child.stdout });
  lines.on("line", options.onLine);
  const linesDone = new Promise<void>((resolve) => lines.once("close", resolve));

  const exit = await new Promise<GroupExit>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    // Anything still running would hold its ports, and could keep our end of its output
    // open forever. The group is ours alone, so clear it out.
    child.once("exit", () => killGroup("SIGKILL"));
    child.once("close", (code) => resolve({ code }));
  });
  clearTimeout(timeout);
  clearTimeout(killTimer);
  signal?.removeEventListener("abort", onAbort);
  if (!exit.error) await linesDone;
  return stopped ? { ...exit, stopped } : exit;
}

export function startError(command: string, error: Error): string {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    ? `Could not find "${command}". Is it installed and on your PATH?`
    : `Could not start "${command}": ${error.message}`;
}

/** Keys that only Dichestra itself may use. The last two can manage a whole organization. */
const OUR_KEYS = ["DICHESTRA_API_KEY", "ANTHROPIC_ADMIN_KEY", "OPENAI_ADMIN_KEY"];

/** Our environment, without the keys that are not for agents. */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of OUR_KEYS) delete env[name];
  return env;
}
