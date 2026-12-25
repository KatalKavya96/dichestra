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
  await mkdir(path.join(repo, STATE_DIR), { recursive: true });
  const commonDir = (await git(repo, ["rev-parse", "--git-common-dir"])).trim();
  const file = path.resolve(repo, commonDir, "info", "exclude");
  const current = await readFile(file, "utf8").catch(() => "");
  const entry = `/${STATE_DIR}/`;
  if (current.split("\n").includes(entry)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current === "" || current.endsWith("\n") ? "" : "\n"}${entry}\n`);
}

const lastChange = new Map<string, Promise<unknown>>();

/**
 * Adds or removes a worktree, one at a time in each repository. Git deletes its folder for
 * worktrees along with the last one, which fails if another is being added at that moment.
 */
function changeWorktrees(repo: string, args: string[]): Promise<string> {
  const change = (lastChange.get(repo) ?? Promise.resolve()).then(() => git(repo, args));
  lastChange.set(
    repo,
    change.catch(() => {}),
  );
  return change;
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
  await changeWorktrees(repo, [
    "worktree",
    "add",
    "-b",
    worktree.branch,
    worktree.path,
    baseCommit,
  ]);
  return worktree;
}

export async function removeWorktree(repo: string, worktree: Worktree): Promise<void> {
  await changeWorktrees(repo, ["worktree", "remove", "--force", worktree.path]);
  await git(repo, ["branch", "-D", worktree.branch]);
}

/**
 * Collects everything an agent changed since the base commit: its commits, its
 * uncommitted edits and its new files.
 */
export async function collectChanges(worktree: Worktree): Promise<Changes> {
  return withEverythingStaged(worktree.path, async (env) => {
    const diff = ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-color"];
    const patch = await git(worktree.path, [...diff, "--binary", worktree.baseCommit], env);
    const names = await git(
      worktree.path,
      [...diff, "--name-only", "-z", worktree.baseCommit],
      env,
    );
    return { patch, files: names.split("\0").filter(Boolean) };
  });
}

/**
 * Saves a checkout's current files as one commit on top of `parent`, whatever the agent
 * committed or left uncommitted. No branch moves and no hook runs.
 */
export async function snapshot(checkout: string, parent: string, message: string): Promise<string> {
  const tree = await withEverythingStaged(checkout, (env) => git(checkout, ["write-tree"], env));
  return commitTree(checkout, tree.trim(), parent, message);
}

export async function commitTree(
  repo: string,
  tree: string,
  parent: string,
  message: string,
): Promise<string> {
  // The commits are the user's. Someone who never set up a name still gets a result.
  const known = await git(repo, ["var", "GIT_AUTHOR_IDENT"]).then(
    () => true,
    () => false,
  );
  const identity = known
    ? []
    : ["-c", "user.name=Dichestra", "-c", "user.email=dichestra@localhost"];
  const args = [...identity, "commit-tree", tree, "-p", parent, "-m", message];
  return (await git(repo, args)).trim();
}

export async function sameFiles(repo: string, a: string, b: string): Promise<boolean> {
  const trees = await git(repo, ["rev-parse", `${a}^{tree}`, `${b}^{tree}`]);
  const [first, second] = trees.trim().split("\n");
  return first === second;
}

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** Creates a checkout that is on no branch, for looking at commits. */
export async function addCheckout(repo: string, dir: string, commit: string): Promise<void> {
  await changeWorktrees(repo, [...NO_HOOKS, "worktree", "add", "--detach", dir, commit]);
}

/** Shows another commit in a checkout. Ignored files stay, so dependencies are kept. */
export async function showCommit(checkout: string, commit: string): Promise<void> {
  await git(checkout, [...NO_HOOKS, "checkout", "--quiet", "--force", "--detach", commit]);
  await git(checkout, ["clean", "-fdq"]);
}

export async function removeCheckout(repo: string, dir: string): Promise<void> {
  await changeWorktrees(repo, ["worktree", "remove", "--force", dir]);
}

export interface MergeResult {
  tree: string;
  /** Files with conflict markers, or that need a decision, such as edited and deleted. */
  conflicts: string[];
}

/** Merges two commits without a checkout. On a conflict, the tree contains the markers. */
export async function mergeTrees(repo: string, ours: string, theirs: string): Promise<MergeResult> {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs];
  let output: string;
  try {
    output = await git(repo, args);
  } catch (error) {
    const { code, stdout } = error as { code?: unknown; stdout?: string };
    if (code !== 1 || !stdout) throw error; // 1 means there are conflicts
    output = stdout;
  }
  const [tree = "", ...conflicts] = output.split("\0").filter(Boolean);
  return { tree: tree.trim(), conflicts };
}

/** Whether merging `commit` into the user's checkout would only add what grew from it. */
export async function isInCheckout(repo: string, commit: string): Promise<boolean> {
  return git(repo, ["merge-base", "--is-ancestor", commit, "HEAD"]).then(
    () => true,
    () => false,
  );
}

/** Merges into the user's current branch. If that fails, the checkout is as it was before. */
export async function mergeIntoCheckout(repo: string, commit: string, message: string) {
  try {
    await git(repo, ["merge", "--quiet", "--no-edit", "-m", message, commit]);
  } catch (error) {
    // Git refuses up front if it would overwrite local edits, and then there is nothing to abort.
    await git(repo, ["merge", "--abort"]).catch(() => {});
    const { stderr, stdout } = error as { stderr?: string; stdout?: string };
    throw new Error((stderr || stdout || String(error)).trim());
  }
}

/** Runs git with an index that holds the checkout's files, leaving its real index alone. */
async function withEverythingStaged<T>(
  checkout: string,
  action: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "dichestra-index-"));
  const env = { GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    await git(checkout, ["read-tree", "HEAD"], env);
    await git(checkout, ["add", "-A"], env);
    return await action(env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
