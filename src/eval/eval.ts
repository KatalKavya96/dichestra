import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Agent, AgentLimits } from "../agents/types.js";
import { Budget, BudgetSpent } from "../budget/budget.js";
import { openBudget } from "../budget/spending.js";
import { coordinate } from "../coordinator/coordinate.js";
import { EventLog } from "../event-log.js";
import { git } from "../git.js";
import type { ModelAdapter } from "../models/types.js";
import { type CheckConfig, loadCheckConfig } from "../pipeline/checks.js";
import { type RunSession, run, startRun } from "../run.js";
import type { Team } from "../team/team.js";
import { excludeStateDir, findRepoRoot, resolveCommit, snapshot } from "../worktree.js";
import {
  asTeam,
  defaultLineups,
  EVALS_FILE,
  type EvalLineup,
  type Evals,
  type EvalTask,
} from "./config.js";
import { type Contestant, judge } from "./judge.js";
import {
  type Cell,
  type CellResult,
  conclude,
  type EvalSetup,
  type Judgement,
  plural,
  type Row,
  summarize,
} from "./numbers.js";
import { type Sandbox, score, validate, withSandbox } from "./sandbox.js";
import { type Skill, saveSkills } from "./skills.js";

/** Of the budget, for the judge. */
const FOR_JUDGE = 0.1;
/** Less is not enough for any real task, and would only be wasted. */
const LEAST_PER_CELL = 0.1;

const VENDORS: Record<string, string> = { claude: "anthropic", codex: "openai" };

export type EvalEvent =
  | { type: "message"; text: string }
  | ({ type: "eval_started" } & EvalSetup)
  | { type: "task_checked"; task: string; problem?: string }
  | ({ type: "cell_started" } & Cell)
  | ({ type: "cell_finished" } & CellResult)
  | ({ type: "judged" } & Judgement);

export interface EvalOptions {
  cwd: string;
  evals: Evals;
  team: Team;
  limits: AgentLimits;
  /** How many attempts run at the same time. */
  parallel?: number;
  session?: RunSession;
  signal?: AbortSignal | undefined;
  /** Checking the tasks costs nothing. This is asked before anything does. */
  approve: (setup: EvalSetup) => Promise<boolean>;
  onEvent?: (event: EvalEvent) => void;
}

export interface EvalResult {
  logFile: string;
  rows: Row[];
  cells: CellResult[];
  text: string;
  cancelled: boolean;
  /** Set when it could not go on. The attempts before that are still there. */
  error?: string;
  spent: number;
}

/** One line-up, ready to work. */
interface Player {
  id: string;
  about: string;
  lineup: EvalLineup;
  solve: (sandbox: Sandbox, task: EvalTask, session: RunSession) => Promise<Attempt>;
}

interface Attempt {
  /** Missing if there is nothing to score. */
  commit?: string;
  reason: string;
  /** It could not work at all, which says nothing about how good it is. */
  broken: boolean;
  usd: number;
}

/**
 * Lets several line-ups do the same tasks from the project's history, and compares them.
 * Whether a task is solved is decided by the tests that came with the real solution.
 */
export async function evaluate(options: EvalOptions): Promise<EvalResult> {
  const { evals, team, limits, signal } = options;
  const repo = await findRepoRoot(options.cwd);
  await excludeStateDir(repo);
  const session = options.session ?? startRun(repo);
  const { log } = session;
  const emit = (event: EvalEvent) => {
    log.append("coordinator", event.type, event);
    options.onEvent?.(event);
  };
  const say = (text: string) => emit({ type: "message", text });
  const cells: CellResult[] = [];
  let setup: EvalSetup | undefined;
  const budget = new Budget(evals.budgetUsd, (state) => log.append(null, "budget", state));
  const finish = (status: "done" | "cancelled" | "failed", text: string): EvalResult => {
    log.append("coordinator", "finished", {
      status,
      ...(status === "failed" ? { error: text } : {}),
    });
    const rows = setup ? summarize(setup, cells) : [];
    const { spent } = budget.state;
    return { logFile: log.file, rows, cells, text, cancelled: status === "cancelled", spent };
  };

  const lineups = evals.lineups ?? defaultLineups(team.lineup());
  const names = Object.keys(lineups);
  log.append("coordinator", "goal", {
    goal: `Compare ${names.join(", ")} on ${plural(evals.tasks.length, "task")}`,
    eval: true,
  });
  try {
    if (evals.tasks.length === 0) throw new Error(`There are no tasks in ${EVALS_FILE}`);
    const config = await loadCheckConfig(repo, await resolveCommit(repo, "HEAD"));
    if (!config) {
      throw new Error(
        'Tests decide who solved a task, so this needs a committed dichestra.json that says how to run them, for example {"setup": "npm ci", "check": "npm test", "image": "node:22"}',
      );
    }
    // Everything that can be wrong is found out before the first dollar.
    const attempts = evals.tasks.length * names.length * evals.repeat;
    const judgeModel = evals.judge ? team.model(evals.judge) : undefined;
    const perCell = (evals.budgetUsd * (judgeModel ? 1 - FOR_JUDGE : 1)) / attempts;
    if (perCell < LEAST_PER_CELL) {
      throw new Error(
        `$${evals.budgetUsd} is too little for ${plural(attempts, "attempt")}. Raise budgetUsd in ${EVALS_FILE} to at least $${Math.ceil((LEAST_PER_CELL * evals.budgetUsd) / perCell)}, or compare less`,
      );
    }
    const priceOf = team.priceOf;
    if (evals.judge && !priceOf(evals.judge)) {
      throw new Error(`The price of the judge ${evals.judge} is not known`);
    }
    const players = names.map((id) =>
      playerFor(id, lineups[id] as EvalLineup, team, { usd: perCell, limits, signal }),
    );

    setup = {
      tasks: evals.tasks.map(({ id, type }) => ({ id, type })),
      lineups: players.map(({ id, about }) => ({ id, about })),
      ...{ repeat: evals.repeat, budgetUsd: evals.budgetUsd },
    };
    emit({ type: "eval_started", ...setup });
    const tasks: EvalTask[] = [];
    for (const task of evals.tasks) {
      const problem = await validate(repo, task, config, signal);
      signal?.throwIfAborted();
      emit({ type: "task_checked", task: task.id, ...(problem ? { problem } : {}) });
      if (!problem) tasks.push(task);
    }
    if (tasks.length === 0) throw new Error("None of the tasks can decide anything");
    setup = { ...setup, tasks: tasks.map(({ id, type }) => ({ id, type })) };
    if (!(await options.approve(setup))) return finish("cancelled", "");

    const queue = tasks.flatMap((task) =>
      Array.from({ length: evals.repeat }, (_, index) =>
        players.map((player) => ({ task, player, attempt: index + 1 })),
      ).flat(),
    );
    const patches = new Map<string, Contestant[]>();
    await inParallel(options.parallel ?? 1, queue, async ({ task, player, attempt }) => {
      signal?.throwIfAborted();
      const cell: Cell = { task: task.id, lineup: player.id, attempt };
      emit({ type: "cell_started", ...cell });
      const startedAt = Date.now();
      const hold = budget.hold(Math.min(perCell, budget.available));
      const dir = path.join(session.dir, "attempts", `${task.id}.${player.id}.${attempt}`);
      const outcome = await attemptOne(repo, task, player, config, dir, signal);
      hold.settle(outcome.usd);
      signal?.throwIfAborted();
      const { patch, workMs, ...result } = outcome;
      const finished = { ...cell, ...result, durationMs: workMs ?? Date.now() - startedAt };
      cells.push(finished);
      emit({ type: "cell_finished", ...finished });
      if (result.result === "passed" && patch !== undefined) {
        const known = patches.get(task.id) ?? [];
        // One for each line-up is enough to compare.
        if (!known.some(({ lineup }) => lineup === player.id)) {
          patches.set(task.id, [...known, { lineup: player.id, patch }]);
        }
      }
    });

    if (judgeModel) {
      const vendor = judgeModel.id.split("/")[0];
      const kin = players.filter(({ lineup }) =>
        Object.keys(lineup.agents).some((agent) => VENDORS[agent] === vendor),
      );
      if (kin.length > 0 && kin.length < players.length) {
        say(
          `The judge comes from the same vendor as ${kin.map(({ id }) => id).join(" and ")}. Models tend to prefer work like their own, so do not rely on it alone.`,
        );
      }
      await judgeAll(judgeModel, tasks, patches, { budget, priceOf }, emit, signal);
    }
    const rows = summarize(setup, cells);
    await saveSkills(repo, skillsFrom(players, rows));
    const text = conclude(rows, cells);
    say(text);
    return finish("done", text);
  } catch (error) {
    if (signal?.aborted) return finish("cancelled", "");
    const message = error instanceof Error ? error.message : String(error);
    return { ...finish("failed", message), text: "", error: message };
  }
}

function playerFor(
  id: string,
  lineup: EvalLineup,
  team: Team,
  options: { usd: number; limits: AgentLimits; signal: AbortSignal | undefined },
): Player {
  const { usd, limits, signal } = options;
  const own = team.with({ ...asTeam(lineup), budgetUsd: usd });
  const common = { limits, ...(signal ? { signal } : {}) };
  if (lineup.planner) {
    const members = own.members();
    return {
      ...{ id, lineup, about: describe(lineup, members.agents) },
      async solve({ dir }, task, session) {
        const result = await coordinate({
          ...{ cwd: dir, goal: task.prompt, session, merge: true, ...members, ...common },
          approve: async () => ({ type: "approve" }),
        });
        const spent = result.budget?.spent ?? 0;
        const commit = result.merge?.result?.commit;
        if (commit) return { commit, reason: "", broken: false, usd: spent };
        const unfinished = result.report?.threads.filter(({ status }) => status !== "completed");
        const rejected = result.merge?.verdicts.find(({ status }) => status === "rejected");
        const reason = result.error ?? rejected?.reason ?? (result.text || "It changed nothing");
        const broken = result.error
          ? !result.overBudget
          : unfinished?.some(({ status, limit }) => status === "failed" && !limit) === true;
        return { reason, broken, usd: spent };
      },
    };
  }
  const { agents, budget } = own.soloist();
  const agent = Object.values(agents)[0] as Agent;
  return {
    ...{ id, lineup, about: describe(lineup, agents) },
    async solve({ dir, baseCommit }, task, session) {
      const spending = openBudget(budget, session.log);
      const { adapter, model } = agent;
      const report = await run({
        ...{ cwd: dir, session, isAll: true, ...common, spending },
        threads: [{ id: "alone", adapter, model, prompt: task.prompt }],
      });
      const [thread] = report.threads;
      const spent = spending?.budget.state.spent ?? 0;
      if (thread?.status !== "completed") {
        const { limit, status, text = "" } = thread ?? {};
        return { reason: text, broken: status === "failed" && !limit, usd: spent };
      }
      if (thread.files.length === 0) {
        return { reason: "It changed nothing", broken: false, usd: spent };
      }
      const commit = await snapshot(thread.worktree.path, baseCommit, task.id);
      return { commit, reason: "", broken: false, usd: spent };
    },
  };
}

const describe = ({ planner, reviewer }: EvalLineup, agents: Record<string, Agent>) => {
  const names = Object.values(agents)
    .map(({ adapter, model }) => `${adapter.label}${model ? ` (${model})` : ""}`)
    .join(" and ");
  return planner
    ? `${planner} plans, ${names} build${reviewer?.includes("/") ? `, ${reviewer} reviews` : ""}`
    : `${names} alone`;
};

/** One line-up tries one task, in a repository of its own. Never throws for its failures. */
async function attemptOne(
  repo: string,
  task: EvalTask,
  player: Player,
  config: CheckConfig,
  dir: string,
  signal: AbortSignal | undefined,
): Promise<Pick<CellResult, "result" | "reason" | "usd"> & { patch?: string; workMs?: number }> {
  await mkdir(dir, { recursive: true });
  const runId = path.basename(dir).replaceAll(".", "-");
  const session = { runId, dir, log: new EventLog(path.join(dir, "events.jsonl")) };
  let usd = 0;
  let workMs: number | undefined;
  try {
    return await withSandbox(repo, task, config, async (sandbox) => {
      const startedAt = Date.now();
      const { commit, reason, broken, ...work } = await player.solve(sandbox, task, session);
      usd = work.usd;
      // The time of the final check is the same for everyone and says nothing about them.
      workMs = Date.now() - startedAt;
      if (!commit) return { result: broken ? "broken" : "failed", reason, usd, workMs };
      const diff = ["diff", "--no-ext-diff", "--no-color", "--binary", sandbox.baseCommit, commit];
      const patch = await git(sandbox.dir, diff);
      await writeFile(path.join(dir, "work.patch"), patch);
      const check = await score(repo, sandbox, task, config, commit, signal);
      return {
        ...{ result: check.ok ? "passed" : "failed", patch, usd, workMs },
        reason: check.ok ? "" : check.output.slice(-1_000),
      };
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const result = error instanceof BudgetSpent ? "failed" : "broken";
    return { result, reason, usd, ...(workMs === undefined ? {} : { workMs }) };
  }
}

/** Compares only work that passes. Where tests see a difference, an opinion adds nothing. */
async function judgeAll(
  model: ModelAdapter,
  tasks: EvalTask[],
  patches: Map<string, Contestant[]>,
  spending: Parameters<typeof judge>[3],
  emit: (event: EvalEvent) => void,
  signal: AbortSignal | undefined,
) {
  for (const { id, prompt } of tasks) {
    const passed = patches.get(id) ?? [];
    for (const [index, first] of passed.entries()) {
      for (const second of passed.slice(index + 1)) {
        try {
          const verdict = await judge(model, prompt, [first, second], spending, signal);
          emit({ type: "judged", task: id, lineups: [first.lineup, second.lineup], ...verdict });
        } catch (error) {
          signal?.throwIfAborted();
          const reason = error instanceof Error ? error.message : String(error);
          emit({ type: "message", text: `The judge could not compare ${id}: ${reason}` });
          if (error instanceof BudgetSpent) return;
        }
      }
    }
  }
}

/** Only from agents that worked alone. In a team, nobody can say whose merit it was. */
function skillsFrom(players: Player[], rows: Row[]): Skill[] {
  const at = new Date().toISOString();
  return players.flatMap(({ id, lineup }) => {
    if (lineup.planner) return [];
    const [[agent, { model = null }] = ["", {}]] = Object.entries(lineup.agents);
    const row = rows.find((row) => row.lineup === id);
    return Object.entries(row?.byType ?? {}).map(([type, { passed, tried }]) => ({
      ...{ agent, model, type, passed, tried, at },
    }));
  });
}

async function inParallel<T>(count: number, items: T[], work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: count }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) await work(item);
    }),
  );
}
