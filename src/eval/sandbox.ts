import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../git.js";
import { type CheckConfig, type CheckResult, CONFIG_FILE, runCheck } from "../pipeline/checks.js";
import { addCheckout, showCommit, snapshot } from "../worktree.js";
import { EVALS_FILE, type EvalTask } from "./config.js";

/** A repository in which one task has not been solved yet. */
export interface Sandbox {
  dir: string;
  baseCommit: string;
}

/**
 * Makes a repository that ends just before the task was solved. A worktree would not do: it
 * shares all commits with the project, so an agent could find the solution with `git log --all`.
 */
export async function withSandbox<T>(
  repo: string,
  task: EvalTask,
  config: CheckConfig,
  action: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  // Outside of the project, where an agent that looks around would find it.
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "dichestra-eval-")));
  try {
    const dir = path.join(parent, "project");
    await git(parent, ["init", "--quiet", "--initial-branch=main", dir]);
    const before = (await git(repo, ["rev-parse", `${task.commit}^`])).trim();
    await git(dir, ["fetch", "--quiet", "--no-tags", repo, before]);
    await git(dir, ["reset", "--quiet", "--hard", before]);
    // It says where the project is.
    await rm(path.join(dir, ".git", "FETCH_HEAD"), { force: true });
    // Older commits have no check yet, or another one. All tasks use today's.
    await writeFile(path.join(dir, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
    await rm(path.join(dir, EVALS_FILE), { force: true });
    const baseCommit = await snapshot(dir, before, "Set up the check");
    await git(dir, ["reset", "--quiet", "--hard", baseCommit]);
    return await action({ dir, baseCommit });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

/**
 * Runs the project's check on a commit, with the tests of the real solution. They replace
 * whatever the agent made of these files. This brings the solution into the sandbox, so
 * nobody may work in there anymore.
 */
export async function score(
  repo: string,
  { dir }: Sandbox,
  task: EvalTask,
  config: CheckConfig,
  /** Leave it out to score the real solution. */
  commit: string = task.commit,
  signal?: AbortSignal,
): Promise<CheckResult> {
  await git(dir, ["fetch", "--quiet", "--no-tags", repo, task.commit]);
  const checkout = path.join(path.dirname(dir), "score");
  await rm(checkout, { recursive: true, force: true });
  await git(dir, ["worktree", "prune"]);
  await addCheckout(dir, checkout, commit);
  await showCommit(checkout, commit);
  await git(checkout, ["checkout", "--quiet", task.commit, "--", ...task.tests]);
  return runCheck({ ...config, ...(task.check ? { check: task.check } : {}) }, checkout, signal);
}

/**
 * The tests have to fail before the solution and pass with it. If they pass before, every
 * line-up solves the task by doing nothing. If they fail with it, none ever can.
 */
export async function validate(
  repo: string,
  task: EvalTask,
  config: CheckConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return withSandbox(repo, task, config, async (sandbox) => {
    const solved = await score(repo, sandbox, task, config, task.commit, signal);
    if (!solved.ok) {
      return `Its tests fail even with the real solution: ${solved.output.slice(-300)}`;
    }
    const before = await score(repo, sandbox, task, config, sandbox.baseCommit, signal);
    return before.ok ? "Its tests already pass before the work, so they decide nothing" : undefined;
  }).catch((error: unknown) => {
    signal?.throwIfAborted();
    return `It could not be checked: ${error instanceof Error ? error.message : String(error)}`;
  });
}
