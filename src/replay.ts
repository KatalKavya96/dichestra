import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentLimits } from "./agents/types.js";
import { modelWithin, type Spending } from "./budget/spending.js";
import { MAX_STEPS, SUBMIT_PLAN } from "./coordinator/coordinate.js";
import { runLoop, ToolError } from "./coordinator/loop.js";
import { checkPlan, type Plan, planSchema } from "./coordinator/plan.js";
import { repoTools, tool } from "./coordinator/repo-tools.js";
import type { LogEntry } from "./event-log.js";
import { git } from "./git.js";
import type { ModelAdapter } from "./models/types.js";
import { type Finding, nameOf, type Reviewer, review } from "./pipeline/review.js";
import { logFile } from "./run.js";
import { addCheckout, removeCheckout, STATE_DIR, snapshot } from "./worktree.js";

/** What a log says about one run. */
export interface PastRun {
  runId: string;
  entries: LogEntry[];
}

/** Without an id, the newest run of a goal. */
export async function openRun(repo: string, runId?: string): Promise<PastRun> {
  const names = await readdir(path.join(repo, STATE_DIR, "runs")).catch((): string[] => []);
  if (runId && !names.includes(runId)) throw new Error(`There is no run ${runId}`);
  for (const name of runId ? [runId] : names.sort().reverse()) {
    const text = await readFile(logFile(repo, name), "utf8").catch(() => "");
    const entries = text.split("\n").flatMap((line): LogEntry[] => {
      try {
        return line ? [JSON.parse(line)] : [];
      } catch {
        return []; // cut off when the process was killed
      }
    });
    if (runId || entries.some(({ type }) => type === "instructions")) {
      return { runId: name, entries };
    }
  }
  throw new Error("There is no run to look back at");
}

const dataOf = <T>({ entries }: PastRun, type: string) =>
  entries.find((entry) => entry.type === type)?.data as T | undefined;

export interface PlanReplay {
  before: { model: string; plan: Plan | undefined };
  /** Missing if the model answered without a plan. */
  plan?: Plan;
  text: string;
}

/**
 * Gives another model the same goal, on the same commit, with the same instructions. This
 * can be done again exactly, because planning only reads, and a commit never changes.
 * No agent starts.
 */
export async function replayPlan(options: {
  repo: string;
  past: PastRun;
  model: ModelAdapter;
  /** The ids of the agents that a plan can name. */
  agents: string[];
  spending?: Spending | undefined;
  signal?: AbortSignal | undefined;
}): Promise<PlanReplay> {
  const { repo, past, model, agents, spending, signal } = options;
  const goal = dataOf<{ model: string; baseCommit: string }>(past, "goal");
  const told = dataOf<{ system: string; prompt: string }>(past, "instructions");
  if (!goal || !told) throw new Error("No model planned this run, so there is no plan to replay");
  let plan: Plan | undefined;
  const submit = tool({
    ...SUBMIT_PLAN,
    input: planSchema(agents),
    run(submitted) {
      const checked = checkPlan(submitted as Plan);
      if ("problems" in checked) {
        throw new ToolError(`Fix these problems:\n- ${checked.problems.join("\n- ")}`);
      }
      plan = checked.plan;
      return "The plan is only compared with another one. Nothing runs. You are finished.";
    },
  });
  const text = await runLoop({
    model: modelWithin(model, spending),
    ...{ system: told.system, prompt: told.prompt, maxSteps: MAX_STEPS, signal },
    tools: [...repoTools(repo, goal.baseCommit), submit],
  }).catch((error: unknown) => {
    if (!plan || signal?.aborted) throw error;
    return "";
  });
  const before = dataOf<{ plan: Plan }>(past, "plan_submitted")?.plan;
  return { before: { model: goal.model, plan: before }, ...(plan ? { plan } : {}), text };
}

export interface ReviewReplay {
  thread: string;
  before: { reviewer: string; findings: Finding[] };
  now: { reviewer: string } & ({ findings: Finding[] } | { error: string });
}

/**
 * Shows another reviewer the changes that the first one saw: would it have found the same?
 * What goes in is taken from the log, so later fixes do not give anything away.
 */
export async function replayReviews(options: {
  repo: string;
  past: PastRun;
  reviewer: Reviewer;
  limits: AgentLimits;
  spending?: Spending | undefined;
  signal?: AbortSignal | undefined;
}): Promise<ReviewReplay[]> {
  const { repo, past, reviewer, limits, spending, signal } = options;
  const baseCommit = dataOf<{ baseCommit: string }>(past, "run_started")?.baseCommit;
  const results: ReviewReplay[] = [];
  for (const [index, entry] of past.entries.entries()) {
    const { thread, type, data } = entry;
    const { kind, prompt = "" } = data as { kind?: string; prompt?: string };
    if (!baseCommit || !thread || type !== "work_started" || kind !== "review") continue;
    // The first review of each task. Later ones already know what the first one said.
    if (results.some((result) => result.thread === thread)) continue;
    const answer = past.entries
      .slice(index)
      .find((later) => later.thread === thread && later.type === "review");
    const [, task, patch] =
      prompt.match(/<task>\n([\s\S]*?)\n<\/task>\n\n<change>\n([\s\S]*)\n<\/change>/) ?? [];
    if (!answer || !task || !patch) continue;
    const before = answer.data as ReviewReplay["before"];
    const name = nameOf(reviewer);
    const dir = path.join(repo, STATE_DIR, "wt", past.runId, `replay-${thread}`);
    try {
      await addCheckout(repo, dir, baseCommit);
      const file = path.join(repo, STATE_DIR, "runs", past.runId, `replay-${thread}.patch`);
      await writeFile(file, `${patch}\n`);
      await git(dir, ["apply", file]).finally(() => rm(file));
      const commit = await snapshot(dir, baseCommit, `Replay ${thread}`);
      const { findings } = await review(
        { reviewer, checkout: dir, commit, task, patch, limits, spending },
        { ...(signal ? { signal } : {}), onPrompt() {} },
      );
      results.push({ thread, before, now: { reviewer: name, findings } });
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      results.push({ thread, before, now: { reviewer: name, error: message } });
    } finally {
      await removeCheckout(repo, dir).catch(() => {});
    }
  }
  if (results.length === 0) throw new Error("Nothing was reviewed in this run");
  return results;
}
