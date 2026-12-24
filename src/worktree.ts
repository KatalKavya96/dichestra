import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "./git.js";

export const STATE_DIR = ".dichestra";

export interface Worktree {
  path: string;
  branch: string;
  baseCommit: string;
}

export interface Changes {
  patch: string;
  files: string[];
}

export async function findRepoRoot(cwd: string): Promise<string> {
  try {
    return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new Error(`${cwd} is not inside a git repository`);
  }
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  try {
    return (
      await git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
    ).trim();
  } catch {
    throw new Error(`"${ref}" is not a commit in this repository`);
  }
}

export async function hasUncommittedChanges(repo: string): Promise<boolean> {
  return (await git(repo, ["status", "--porcelain"])).trim() !== "";
}

/**
 * Hides our state directory from git using the repository's private exclude file, so
 * the user's own .gitignore is left alone.
 */
export async function excludeStateDir(repo: string): Promise<void> {
  const commonDir = (await git(repo, ["rev-parse", "--git-common-dir"])).trim();
  const file = path.resolve(repo, commonDir, "info", "exclude");
  const current = await readFile(file, "utf8").catch(() => "");
  const entry = `/${STATE_DIR}/`;
  if (current.split("\n").includes(entry)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current === "" || current.endsWith("\n") ? "" : "\n"}${entry}\n`);
}

export async function addWorktree(
  repo: string,
  runId: string,
  threadId: string,
  baseCommit: string,
): Promise<Worktree> {
  const worktree = {
    path: path.join(repo, STATE_DIR, "wt", runId, threadId),
    branch: `dx/${runId}/${threadId}`,
    baseCommit,
  };
  await git(repo, ["worktree", "add", "-b", worktree.branch, worktree.path, baseCommit]);
  return worktree;
}

export async function removeWorktree(repo: string, worktree: Worktree): Promise<void> {
  await git(repo, ["worktree", "remove", "--force", worktree.path]);
  await git(repo, ["branch", "-D", worktree.branch]);
}

/**
 * Collects everything an agent changed since the base commit: its commits, its
 * uncommitted edits and its new files. It stages into a temporary index, so the
 * agent's own staging area is not touched.
 */
export async function collectChanges(worktree: Worktree): Promise<Changes> {
  const dir = await mkdtemp(path.join(tmpdir(), "dichestra-index-"));
  const env = { GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    await git(worktree.path, ["read-tree", "HEAD"], env);
    await git(worktree.path, ["add", "-A"], env);
    const diff = ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-color"];
    const patch = await git(worktree.path, [...diff, "--binary", worktree.baseCommit], env);
    const names = await git(
      worktree.path,
      [...diff, "--name-only", "-z", worktree.baseCommit],
      env,
    );
    return { patch, files: names.split("\0").filter(Boolean) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
