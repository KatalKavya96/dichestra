import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { git } from "../git.js";
import { EACH_OTHER, lineupSchema } from "../team/team.js";
import { resolveCommit } from "../worktree.js";

export const EVALS_FILE = "dichestra.evals.json";
const DEFAULT_BUDGET_USD = 10;

export const TASK_TYPES = ["bug", "feature", "refactor", "other"] as const;
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "Use lower-case letters, digits and -");
const { planner, reviewer, agents } = lineupSchema.shape;

const taskSchema = z.strictObject({
  id: name,
  type: z.enum(TASK_TYPES),
  /** All that the agents are told. */
  prompt: z.string().trim().min(1),
  /** The commit that solved it. Work starts from the one before. */
  commit: z.string().min(1),
  /** Files of that commit that decide whether other work solves it too. */
  tests: z.array(z.string().min(1)).min(1),
  /** Replaces the check in dichestra.json, for example to run fewer tests. */
  check: z.string().min(1).optional(),
});
export type EvalTask = z.infer<typeof taskSchema>;

const memberSchema = agents.valueType.omit({ on: true });
const entrySchema = z.strictObject({
  /** The model that plans. Without one, a single agent works alone and nobody reviews it. */
  planner: planner.optional(),
  reviewer: reviewer.optional(),
  agents: z.record(z.string(), memberSchema),
});
export type EvalLineup = z.infer<typeof entrySchema>;

const evalsSchema = z
  .strictObject({
    /** The most that all of it may cost together, in US dollars. */
    budgetUsd: z.number().positive().max(10_000).default(DEFAULT_BUDGET_USD),
    /** How often each line-up tries each task. */
    repeat: z.int().min(1).max(10).default(1),
    /** A model that compares work that passes the tests, as <provider>/<model>. */
    judge: z.string().includes("/").optional(),
    /** Without any, each agent alone is compared with the project's team. */
    lineups: z.record(name, entrySchema).optional(),
    tasks: z.array(taskSchema).max(100),
  })
  .superRefine(({ tasks, lineups = {} }, context) => {
    const ids = tasks.map(({ id }) => id);
    const twice = ids.find((id, index) => ids.indexOf(id) !== index);
    if (twice) context.addIssue(`There are two tasks named ${twice}`);
    for (const [id, { agents, planner, reviewer }] of Object.entries(lineups)) {
      const count = Object.keys(agents).length;
      if (count === 0) context.addIssue(`The line-up ${id} has no agents`);
      if (planner) continue;
      if (count > 1)
        context.addIssue(`The line-up ${id} has several agents, so it needs a planner`);
      if (reviewer) context.addIssue(`The line-up ${id} has a reviewer, so it needs a planner`);
    }
  });
export type Evals = z.infer<typeof evalsSchema>;

/** Undefined if the project has none yet. */
export async function loadEvals(repo: string): Promise<Evals | undefined> {
  const text = await readFile(path.join(repo, EVALS_FILE), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (text === undefined) return undefined;
  try {
    return evalsSchema.parse(JSON.parse(text));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new Error(`${EVALS_FILE} cannot be used:\n${reason}`);
  }
}

/** For projects that name no line-ups. The question everyone has is whether a team is worth it. */
export function defaultLineups(team: EvalLineup & { planner: string }): Record<string, EvalLineup> {
  const alone = Object.entries(team.agents).map(([id, member]) => [
    `${id}-alone`,
    { agents: { [id]: { ...(member.model ? { model: member.model } : {}) } } },
  ]);
  return { ...Object.fromEntries(alone), team };
}

/** The line-up in the form in which a team keeps it. */
export const asTeam = ({ planner = "none/none", reviewer = EACH_OTHER, agents }: EvalLineup) => ({
  planner,
  reviewer,
  agents: Object.fromEntries(
    Object.entries(agents).map(([id, member]) => [id, { on: true, ...member }]),
  ),
});

const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|\/)test_[^/]*$|[._-](test|spec)s?\.[^/]+$|Tests?\.[^/]+$/;

/** Turns a commit that changed code and tests into a task, and adds it to the file. */
export async function addTask(repo: string, ref: string): Promise<EvalTask> {
  const evals = await loadEvals(repo);
  const commit = await resolveCommit(repo, ref);
  await resolveCommit(repo, `${commit}^`).catch(() => {
    throw new Error("Nothing comes before this commit, so there is nothing to start from");
  });
  const files = (
    await git(repo, [
      ...["diff", "--name-only", "--no-renames", "--diff-filter=AM", "-z"],
      ...[`${commit}^`, commit],
    ])
  )
    .split("\0")
    .filter(Boolean);
  const tests = files.filter((file) => TEST_FILE.test(file));
  if (tests.length === 0) {
    throw new Error(
      "This commit changed no tests, so nothing could tell whether other work is right",
    );
  }
  if (tests.length === files.length) {
    throw new Error("This commit changed only tests, so there is nothing left to do in it");
  }
  // GitHub puts the title of a pull request below a line with its number and branch.
  const message = (await git(repo, ["log", "-1", "--format=%B", commit])).replace(
    /^Merge pull request .*\n+(?=\S)/,
    "",
  );
  const [subject = "", ...body] = message
    .split("\n")
    .filter((line) => !/^[\w-]+-by:|^claude-session:/i.test(line));
  // The number of a pull request would lead straight to the solution.
  const title = subject.replace(/\s*\(#\d+\)/g, "");
  const taken = evals?.tasks.map(({ id }) => id) ?? [];
  const base = slug(title) || commit.slice(0, 8);
  const task: EvalTask = {
    id: taken.includes(base) ? `${base}-${commit.slice(0, 6)}` : base,
    type: /\b(fix|bug)/i.test(title) ? "bug" : /\brefactor/i.test(title) ? "refactor" : "feature",
    prompt: [title, ...body].join("\n").trim() || base,
    commit,
    tests,
  };
  const file = path.join(repo, EVALS_FILE);
  // What the user wrote is kept as it is, without our defaults.
  const kept = evals ? JSON.parse(await readFile(file, "utf8")) : { budgetUsd: DEFAULT_BUDGET_USD };
  const next = { ...kept, tasks: [...(kept.tasks ?? []), task] };
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`);
  return task;
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "");
