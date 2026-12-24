import { randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { git } from "../git.js";
import { freePorts } from "../ports.js";
import { childEnv, runGroup, startError } from "../process-group.js";

export const CONFIG_FILE = "dichestra.json";
const OUTPUT_TAIL = 8_000;

const configSchema = z
  .strictObject({
    /** Prepares a fresh checkout, such as "npm ci". It has network access. */
    setup: z.string().min(1).optional(),
    /** Decides whether the code is good, such as "npm test". */
    check: z.string().min(1),
    /** The container image both run in. */
    image: z.string().min(1).optional(),
    /** Runs them straight on this machine instead. */
    runOnHost: z.literal(true).optional(),
    timeoutMinutes: z.number().positive().default(10),
  })
  .refine((config) => (config.image === undefined) !== (config.runOnHost === undefined), {
    message:
      'Set "image" to run the check in a container, or "runOnHost": true to run code written by agents directly on this machine',
  });

export type CheckConfig = z.infer<typeof configSchema>;

export interface CheckResult {
  ok: boolean;
  /** The command that decided the result. */
  command: string;
  /** The end of what it printed. */
  output: string;
  durationMs: number;
}

/**
 * Reads the check from the base commit, not from disk or an agent's branch, so an agent
 * cannot weaken the check that judges it.
 */
export async function loadCheckConfig(
  repo: string,
  commit: string,
): Promise<CheckConfig | undefined> {
  const listed = await git(repo, ["ls-tree", "--name-only", commit, "--", CONFIG_FILE]);
  if (!listed.trim()) return undefined;
  const text = await git(repo, ["show", `${commit}:${CONFIG_FILE}`]);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${CONFIG_FILE} is not valid JSON`);
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${CONFIG_FILE}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * Runs the setup and the check in a checkout. A failing check is a result. Not being able
 * to run it at all is thrown, because that says nothing about the code.
 */
export async function runCheck(
  config: CheckConfig,
  checkout: string,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const startedAt = Date.now();
  if (config.setup) {
    const setup = await runStep(config, config.setup, { checkout, network: true, signal });
    if (!setup.ok) return { ...setup, durationMs: Date.now() - startedAt };
  }
  const check = await runStep(config, config.check, { checkout, network: false, signal });
  return { ...check, durationMs: Date.now() - startedAt };
}

export interface StepOptions {
  checkout: string;
  network: boolean;
  signal?: AbortSignal | undefined;
}

export async function runStep(
  config: CheckConfig,
  script: string,
  { checkout, network, signal }: StepOptions,
): Promise<{ ok: boolean; command: string; output: string }> {
  signal?.throwIfAborted();
  let output = "";
  const add = (text: string) => {
    output = (output + text).slice(-OUTPUT_TAIL);
  };
  const run = (command: string, args: string[], env: NodeJS.ProcessEnv) =>
    runGroup(command, args, {
      cwd: checkout,
      env,
      timeoutMs: config.timeoutMinutes * 60_000,
      signal,
      onLine: (line) => add(`${line}\n`),
      onStderr: add,
    });

  let exit: Awaited<ReturnType<typeof run>>;
  let program = "sh";
  if (config.image) {
    program = process.env.DICHESTRA_DOCKER_BIN ?? "docker";
    const name = `dichestra-${randomBytes(6).toString("hex")}`;
    const args = containerArgs(config.image, name, script, checkout, network);
    try {
      exit = await run(program, args, childEnv());
    } finally {
      // Killing the docker command does not always stop the container behind it.
      await runGroup(program, ["rm", "--force", name], {
        cwd: checkout,
        env: childEnv(),
        timeoutMs: 30_000,
        onLine: () => {},
        onStderr: () => {},
      });
    }
    // Docker uses 125 for its own failures, such as a missing image.
    if (exit.code === 125) throw new Error(`Could not start the container: ${output.trim()}`);
  } else {
    const [port] = await freePorts(1);
    exit = await run("sh", ["-c", script], { ...childEnv(), CI: "1", PORT: String(port) });
  }

  if (exit.error) throw new Error(startError(program, exit.error));
  if (exit.stopped === "cancelled") signal?.throwIfAborted();
  if (exit.stopped === "timed_out") add(`\nStopped after ${config.timeoutMinutes} minutes\n`);
  return { ok: exit.code === 0 && !exit.stopped, command: script, output: output.trim() };
}

/** The container sees one checkout and nothing else of this machine. */
function containerArgs(
  image: string,
  name: string,
  script: string,
  checkout: string,
  network: boolean,
): string[] {
  const user = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : "";
  return [
    // Quiet, or the progress of an image download would be part of the check's output.
    ...["run", "--quiet", "--rm", "--init", "--name", name],
    ...["--network", network ? "bridge" : "none"],
    ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
    ...["--memory", "4g", "--pids-limit", "2048"],
    // Files it creates must belong to us, or we could not delete them.
    ...(user ? ["--user", user] : []),
    ...["--mount", `type=bind,source=${checkout},target=/work`],
    // Git on this machine trusts this file. A test that could rewrite it could point git at
    // a configuration of its own, and through that run commands outside the container.
    ...["--mount", `type=bind,source=${path.join(checkout, ".git")},target=/work/.git,readonly`],
    ...["--workdir", "/work", "--env", "HOME=/tmp", "--env", "CI=1", "--env", "PORT=3000"],
    ...["--entrypoint", "sh", image, "-c", script],
  ];
}
