import { rm } from "node:fs/promises";
import path from "node:path";
import type { Agent, AgentEvent, AgentLimits } from "../agents/types.js";
import { type BudgetOptions, openBudget } from "../budget/spending.js";
import type { CoordinateResult, PlanDecision } from "../coordinator/coordinate.js";
import { type Plan, threadFor } from "../coordinator/plan.js";
import { git } from "../git.js";
import type { MemoryEvent } from "../memory/server.js";
import { normalizePath } from "../ownership.js";
import { type CheckConfig, loadCheckConfig, runStep } from "../pipeline/checks.js";
import {
  type MergeReport,
  Pipeline,
  type PipelineEvent,
  withCheckout,
} from "../pipeline/pipeline.js";
import type { Reviewer } from "../pipeline/review.js";
import { type RunReport, type RunSession, run, startRun } from "../run.js";
import { excludeStateDir, findRepoRoot, resolveCommit, showCommit } from "../worktree.js";
import { type Measurement, measure, type UnsafeCode } from "./measure.js";
import { isSerious, number, percent, score } from "./numbers.js";
import { type Goal, isTest, planAudit } from "./tasks.js";

export interface AuditOptions {
  cwd: string;
  /** Files and folders with the code to look at. */
  paths: string[];
  session?: RunSession;
  /** The agents that tasks can be given to, by name. */
  agents: Record<string, Agent>;
  reviewer?: Reviewer | undefined;
  budget?: BudgetOptions | undefined;
  limits: AgentLimits;
  baseRef?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Measuring costs nothing. This is asked before any agent starts. */
  approve: (plan: Plan, number: number) => Promise<PlanDecision>;
  onEvent?: (thread: string, event: AgentEvent | MemoryEvent | PipelineEvent | Measured) => void;
}

export interface Measured extends Measurement {
  type: "measured";
  when: "before" | "after";
  durationMs: number;
}

/**
 * Finds out what a project's tests miss, lets agents close the gaps, and measures again.
 * The tools decide whether that worked. No model is asked for its opinion on it.
 */
export async function audit(options: AuditOptions): Promise<Omit<CoordinateResult, "usage">> {
  const { limits, signal, agents, reviewer } = options;
  const repo = await findRepoRoot(options.cwd);
  const baseCommit = await resolveCommit(repo, options.baseRef ?? "HEAD");
  await excludeStateDir(repo);
  const session = options.session ?? startRun(repo);
  const { log } = session;
  const onEvent = options.onEvent ?? (() => {});
  log.append("coordinator", "goal", {
    ...{
      goal: `Audit the tests and the safety of ${options.paths.join(", ")}`,
      audit: true,
      baseCommit,
    },
  });
  const spending = openBudget(options.budget, log);
  const say = (text: string) => {
    const event = { type: "message", text } as const;
    log.append("coordinator", event.type, event);
    onEvent("coordinator", event);
    return text;
  };
  const result = { logFile: log.file, cancelled: false };
  let report: RunReport | undefined;
  let merge: MergeReport | undefined;
  const withReport = () => ({
    ...(report ? { report } : {}),
    ...(merge ? { merge } : {}),
    ...(spending ? { budget: spending.budget.state } : {}),
  });
  try {
    const files = await listFiles(repo, baseCommit);
    const paths = checkPaths(options.paths, files);
    const config = await loadCheckConfig(repo, baseCommit);
    if (!config) {
      throw new Error(
        'An audit runs your tests many times, so it needs a committed dichestra.json that says how, for example {"setup": "python -m venv .venv && .venv/bin/pip install -e . pytest", "check": ".venv/bin/pytest", "image": "python:3.13"}',
      );
    }

    const measureAt = async (commit: string, when: Measured["when"]) => {
      const startedAt = Date.now();
      const measurement = await withCheckout(
        { repo, session, baseCommit },
        "audit",
        async (dir) => {
          await showCommit(dir, commit);
          return measure(config, dir, { paths }, signal);
        },
      );
      const event = { type: "measured", when, ...measurement } as const;
      const measured: Measured = { ...event, durationMs: Date.now() - startedAt };
      log.append("coordinator", "measured", measured);
      onEvent("coordinator", measured);
      return measured;
    };

    const before = await measureAt(baseCommit, "before");
    const audited = planAudit(before, Object.keys(agents), files);
    if (!audited) {
      const text = say(
        `${score(before.mutants)} Bandit found nothing serious. There is nothing to do.`,
      );
      log.append("coordinator", "finished", { status: "done" });
      return { ...result, text };
    }
    const { plan, goals } = audited;
    log.append("coordinator", "plan_submitted", { number: 1, plan });
    const answer = await options.approve(plan, 1);
    // The tasks come from measurements, and there is no model here to talk them over with.
    const decision = answer.type === "approve" ? answer : ({ type: "cancel" } as const);
    log.append("coordinator", "plan_decided", { number: 1, decision });
    if (decision.type === "cancel") {
      log.append("coordinator", "finished", { status: "cancelled" });
      return { ...result, text: "", cancelled: true };
    }

    const pipeline = await Pipeline.open({
      ...{ repo, baseCommit, session, limits, spending, signal, reviewer, onEvent },
      agents: Object.values(agents),
      prove: (id, commit) =>
        withCheckout({ repo, session, baseCommit }, `${id}.proof`, async (dir) => {
          const goal = goals.get(id);
          if (!goal) throw new Error(`There is no goal for ${id}`);
          return prove({ goal, config, repo, dir, baseCommit, commit, signal });
        }),
    });
    const threads = plan.tasks.map((task) => threadFor(task, agents));
    report = await run({
      ...{ cwd: repo, threads, limits, baseRef: baseCommit, session, onEvent },
      shareMemory: true,
      others: Object.values(agents),
      spending,
      note: pipeline.promptNote,
      ...(signal ? { signal } : {}),
    });
    merge = await pipeline.merge(threads, report);
    const after = merge.result ? await measureAt(merge.result.commit, "after") : undefined;
    const text = say(sumUp(before, after));
    log.append("coordinator", "finished", { status: "done" });
    return { ...result, text, ...withReport() };
  } catch (error) {
    if (signal?.aborted) {
      log.append("coordinator", "finished", { status: "cancelled" });
      return { ...result, text: "", cancelled: true, ...withReport() };
    }
    const message = error instanceof Error ? error.message : String(error);
    log.append("coordinator", "finished", { status: "failed", error: message });
    return { ...result, text: "", error: message, ...withReport() };
  }
}

interface ProofOptions {
  goal: Goal;
  config: CheckConfig;
  repo: string;
  dir: string;
  baseCommit: string;
  commit: string;
  signal: AbortSignal | undefined;
}

/** Runs only after the project's own check has passed on the change. */
async function prove(options: ProofOptions): Promise<{ ok: boolean; text: string }> {
  const { goal, config, repo, dir, baseCommit, commit, signal } = options;
  const names = ["diff", "--name-only", "--no-renames", "-z", baseCommit, commit];
  const changed = (await git(repo, names)).split("\0").filter(Boolean);
  const code = changed.filter((file) => !isTest(file));
  await showCommit(dir, commit);

  if (goal.kind === "tests") {
    if (code.length > 0) {
      return {
        ok: false,
        text: `This task may only add tests, but it changed ${code.join(", ")}.`,
      };
    }
    const only = goal.survivors.map(({ name }) => name);
    const { mutants } = await measure(config, dir, { paths: [goal.file], only }, signal);
    const text = `The new tests notice ${mutants.killed} of the ${number(only.length, "change")} that the old ones missed.`;
    return { ok: mutants.killed > 0, text };
  }

  const paths = [...new Set(goal.findings.map(({ file }) => file))];
  const stillThere = await git(repo, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    commit,
    "--",
    ...paths,
  ]);
  const unsafe = stillThere
    ? (
        await measure(
          config,
          dir,
          { paths: stillThere.split("\0").filter(Boolean), only: [] },
          signal,
        )
      ).unsafe
    : [];
  const left = unsafe.filter(isSerious);
  const solved = withoutThose(goal.findings, left);
  if (withoutThose(left, goal.findings).length > 0) {
    return {
      ok: false,
      text: `Bandit reports something new: ${describe(withoutThose(left, goal.findings))}`,
    };
  }
  if (solved.length === 0) {
    return {
      ok: false,
      text: "Bandit still reports everything it did before, so nothing is fixed.",
    };
  }
  if (code.length === changed.length) {
    return { ok: false, text: "There is no test that shows what the fix is for." };
  }

  // The new tests with the old code. If they pass there, they do not show the problem.
  const old = new Set(await listFiles(repo, baseCommit));
  for (const file of code) {
    if (old.has(file)) await git(dir, ["checkout", "--quiet", baseCommit, "--", file]);
    else await rm(path.join(dir, file), { force: true });
  }
  const check = await runStep(config, config.check, { checkout: dir, network: false, signal });
  const fixed = `${solved.length} of ${number(goal.findings.length, "finding")} solved`;
  return check.ok
    ? {
        ok: false,
        text: `${fixed}, but the new tests also pass on the old code, so they show nothing.`,
      }
    : { ok: true, text: `${fixed}, and the new tests fail on the old code.` };
}

/** Compared by what the code says, because every fix moves the lines below it. */
function withoutThose(findings: UnsafeCode[], others: UnsafeCode[]): UnsafeCode[] {
  const key = ({ rule, file, code }: UnsafeCode) => JSON.stringify([rule, file, code]);
  const known = others.map(key);
  return findings.filter((finding) => {
    const index = known.indexOf(key(finding));
    if (index >= 0) known.splice(index, 1);
    return index < 0;
  });
}

const describe = (findings: UnsafeCode[]) =>
  findings
    .map(({ rule, file, line, problem }) => `${file}:${line} ${problem} (${rule})`)
    .join("; ");

function sumUp(before: Measurement, after: Measurement | undefined): string {
  if (!after) return "None of the work could be merged, so your tests are as they were.";
  const share = ({ tested, killed, unclear }: Measurement["mutants"]) =>
    tested > unclear ? percent(killed, tested - unclear) : "none";
  const serious = (measured: Measurement) => measured.unsafe.filter(isSerious).length;
  const lines = [
    `Before, the tests noticed ${share(before.mutants)} of small changes to the code. With the new work they notice ${share(after.mutants)}.`,
  ];
  if (serious(before) > 0) {
    lines.push(`Serious findings by Bandit went from ${serious(before)} to ${serious(after)}.`);
  }
  return lines.join(" ");
}

async function listFiles(repo: string, commit: string): Promise<string[]> {
  return (await git(repo, ["ls-tree", "-r", "--name-only", "-z", commit]))
    .split("\0")
    .filter(Boolean);
}

function checkPaths(given: string[], files: string[]): string[] {
  if (given.length === 0) throw new Error("Name at least one file or folder to audit");
  const paths = given.map((name) => {
    const clean = normalizePath(name);
    if (clean === null || clean.startsWith("-")) {
      throw new Error(`"${name}" is not a plain path inside the repository`);
    }
    const inside = files.filter(
      (file) => clean === "." || file === clean || file.startsWith(`${clean}/`),
    );
    if (!inside.some((file) => file.endsWith(".py") && !isTest(file))) {
      throw new Error(`There is no committed Python code in "${name}"`);
    }
    return clean;
  });
  return [...new Set(paths)];
}
