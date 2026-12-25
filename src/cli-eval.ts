import type { AgentLimits } from "./agents/types.js";
import { Budget, dollars } from "./budget/budget.js";
import type { Spending } from "./budget/spending.js";
import type { Plan } from "./coordinator/plan.js";
import { addTask, EVALS_FILE, loadEvals } from "./eval/config.js";
import { type EvalEvent, evaluate } from "./eval/eval.js";
import { duration, plural, type Row } from "./eval/numbers.js";
import type { Finding } from "./pipeline/review.js";
import { openRun, replayPlan, replayReviews } from "./replay.js";
import type { Team } from "./team/team.js";

export interface EvalCommand {
  repo: string;
  team: Team;
  limits: AgentLimits;
  signal: AbortSignal;
  /** Undefined without a terminal. */
  ask: ((question: string) => Promise<string | undefined>) | undefined;
}

const print = (...lines: string[]) => process.stdout.write(`${lines.join("\n")}\n`);

/** `dichestra eval add <commit>` and `dichestra eval`. */
export async function evalCommand(
  args: string[],
  {
    yes,
    budgetUsd,
    parallel,
    ask,
    ...options
  }: EvalCommand & {
    yes: boolean;
    budgetUsd: number | undefined;
    parallel: number;
  },
): Promise<number> {
  const { repo } = options;
  if (args[0] === "add" && args.length > 1) {
    for (const ref of args.slice(1)) {
      const { id, type, tests } = await addTask(repo, ref);
      print(`Added ${id} (${type}). Decided by ${tests.join(", ")}`);
    }
    print(
      "",
      `Now read the prompts in ${EVALS_FILE}. An agent sees nothing else, and commit messages often leave out what the tests expect, or give the solution away.`,
    );
    return 0;
  }
  if (args.length > 0) throw new Error("Use dichestra eval, or dichestra eval add <commit>");
  const evals = await loadEvals(repo);
  if (!evals) {
    throw new Error(
      `There is no ${EVALS_FILE} yet. Add commits that changed code and tests with: dichestra eval add <commit>`,
    );
  }
  const result = await evaluate({
    ...options,
    ...{ cwd: repo, evals: { ...evals, ...(budgetUsd ? { budgetUsd } : {}) }, parallel },
    onEvent: printEvent,
    async approve(setup) {
      const attempts = setup.tasks.length * setup.lineups.length * setup.repeat;
      print("", `This is ${plural(attempts, "attempt")}, for at most ${dollars(setup.budgetUsd)}.`);
      if (yes) return true;
      return /^y(es)?$/i.test((await ask?.("Start? [y/N] ")) ?? "");
    },
  });
  if (result.cancelled) print("", "Stopped.");
  if (result.cells.length > 0) {
    printTable(result.rows);
    if (result.text) print("", result.text);
    print("", `Spent ${dollars(result.spent)}, by estimate. Event log: ${result.logFile}`);
  }
  if (result.error) process.stderr.write(`\nStopped by a problem: ${result.error}\n`);
  return result.cancelled || result.error ? 1 : 0;
}

function printEvent(event: EvalEvent): void {
  switch (event.type) {
    case "eval_started":
      print(...event.lineups.map(({ id, about }) => `${id}: ${about}`), "", "Checking the tasks");
      break;
    case "task_checked":
      print(`  ${event.task}: ${event.problem ? `left out. ${event.problem}` : "ok"}`);
      break;
    case "cell_started":
      print(`${event.lineup} starts ${event.task}`);
      break;
    case "cell_finished": {
      const { lineup, task, result, reason, usd } = event;
      const why = reason && `. ${reason.trim().split("\n").at(-1)?.slice(0, 160)}`;
      print(`${lineup} ${WORDS[result]} ${task} (${dollars(usd)})${why}`);
      break;
    }
    case "judged": {
      const { task, lineups, winner, reasons } = event;
      print(`${task}: ${winner ? `${winner} is better` : `${lineups.join(" and ")} are equal`}`);
      print(`  ${reasons[0]}`);
    }
  }
}

const WORDS = { passed: "solved", failed: "did not solve", broken: "could not work on" };

function printTable(rows: Row[]): void {
  const table = [
    ["", "Solved", "Each solved", "Typical time", "Could not work"],
    ...rows.map(({ lineup, passed, tried, usdPerSolved, medianMs, broken }) => [
      lineup,
      `${passed} of ${tried}`,
      usdPerSolved === null ? "-" : dollars(usdPerSolved),
      medianMs === null ? "-" : duration(medianMs),
      String(broken),
    ]),
  ];
  const widths = table[0]?.map((_, column) =>
    Math.max(...table.map((row) => row[column]?.length ?? 0)),
  );
  print("", ...table.map((row) => row.map((cell, i) => cell.padEnd(widths?.[i] ?? 0)).join("  ")));
}

/** `dichestra replay [run]`, with another model in one role. */
export async function replayCommand(
  runId: string | undefined,
  { repo, team, limits, signal }: EvalCommand,
  role: { coordinator?: string | undefined; reviewer?: string | undefined },
): Promise<number> {
  if (!role.coordinator === !role.reviewer) {
    throw new Error("Say who should do it instead, with either --coordinator or --reviewer");
  }
  const past = await openRun(repo, runId);
  const budget = team.budget();
  const spending: Spending | undefined = budget && {
    budget: new Budget(budget.usd),
    priceOf: budget.priceOf,
  };
  const shared = { repo, past, spending, signal };
  if (role.coordinator) {
    const { model, agents } = team.members();
    const { before, plan, text } = await replayPlan({
      ...{ ...shared, model, agents: Object.keys(agents) },
    });
    print(`Run ${past.runId}`, "", ...planLines(before.model, before.plan));
    print("", ...(plan ? planLines(model.id, plan) : [`${model.id} made no plan:`, text]));
  } else {
    const reviewer = team.reviewer();
    if (!reviewer) throw new Error("--reviewer needs the name of an agent or a model");
    print(`Run ${past.runId}`);
    for (const { thread, before, now } of await replayReviews({ ...shared, reviewer, limits })) {
      print("", thread, ...findingLines(before.reviewer, before.findings));
      print(
        ...("error" in now
          ? [`  ${now.reviewer} could not review it: ${now.error}`]
          : findingLines(now.reviewer, now.findings)),
      );
    }
  }
  if (spending) print("", `Spent ${dollars(spending.budget.state.spent)}, by estimate`);
  return 0;
}

const planLines = (who: string, plan: Plan | undefined) => [
  `${who}: ${plan?.summary ?? "made no plan"}`,
  ...(plan?.tasks ?? []).map(
    ({ id, agent, title, owns }) => `  ${id} (${agent}): ${title}. Owns ${owns.join(", ")}`,
  ),
];

const findingLines = (who: string, findings: Finding[]) => [
  `  ${who} found ${findings.length === 0 ? "nothing" : plural(findings.length, "problem")}`,
  ...findings.map(
    ({ severity, location, problem }) =>
      `    [${severity}] ${location}: ${problem.trim().split("\n")[0]}`,
  ),
];
