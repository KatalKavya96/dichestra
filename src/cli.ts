#!/usr/bin/env node
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { claudeCodeAdapter } from "./agents/claude-code.js";
import { codexAdapter } from "./agents/codex.js";
import type { AgentEvent, AgentLimits, Usage } from "./agents/types.js";
import { audit, type Measured } from "./audit/audit.js";
import { isSerious, number, score } from "./audit/numbers.js";
import { type BudgetState, dollars } from "./budget/budget.js";
import { openBudget } from "./budget/spending.js";
import { evalCommand, replayCommand } from "./cli-eval.js";
import { type CoordinateResult, coordinate, type PlanDecision } from "./coordinator/coordinate.js";
import type { Plan } from "./coordinator/plan.js";
import type { MemoryEvent } from "./memory/server.js";
import { MemoryStore } from "./memory/store.js";
import { splitName } from "./models/providers.js";
import { type MergeReport, Pipeline, type PipelineEvent } from "./pipeline/pipeline.js";
import type { Finding } from "./pipeline/review.js";
import {
  memoryFile,
  type RunReport,
  run,
  startRun,
  type ThreadReport,
  type ThreadSpec,
} from "./run.js";
import { ProviderStore } from "./team/provider-store.js";
import { Team, type TeamChange } from "./team/team.js";
import { WebServer } from "./web/server.js";
import {
  excludeStateDir,
  findRepoRoot,
  isInCheckout,
  mergeIntoCheckout,
  resolveCommit,
} from "./worktree.js";

const HELP = `Run Claude Code and Codex side by side on the current repository.

Usage:
  dichestra goal "<goal>"                            a coordinator plans the work, you
                                                     approve it, then the agents run
  dichestra audit <path>...                          measure what the tests of your Python
                                                     code miss, then let agents close the gaps
  dichestra ui                                       the same in your browser, as a chat
  dichestra run --claude "<task>" --codex "<task>"   split: each agent gets its own task
                                                     and they share memory
  dichestra run --both "<task>"                      compete: both get the same task
                                                     and work independently
  dichestra eval                                     compare line-ups on tasks from your
                                                     project's history
  dichestra eval add <commit>...                     make tasks from commits with tests
  dichestra replay [<run>] --coordinator <model>     what would another model have planned?
  dichestra replay [<run>] --reviewer <name>         what would another reviewer have found?
  dichestra facts [query]                            show what the project remembers

Except with --both, finished work is checked, reviewed by someone else and merged onto a
branch of its own. You decide whether it goes into yours. The check comes from
dichestra.json, for example {"setup": "npm ci", "check": "npm test", "image": "node:22"}.

Options:
  --timeout <minutes>       stop an agent after this long (default 15)
  --max-turns <n>           turn limit, for agents that support one (Claude Code)
  --base <ref>              commit the worktrees start from (default HEAD)
  --claude-model <name>     model for Claude Code
  --codex-model <name>      model for Codex
  --claude-easy-model <name>, --codex-easy-model <name>
                            cheaper model for the tasks that the coordinator calls easy
  --coordinator <name>      model that plans, as <provider>/<model>, or claude, codex or
                            claude/<model> to use your sign-in there (default: claude, or
                            anthropic/claude-opus-5-6 if ANTHROPIC_API_KEY is set)
  --backup <name>           model that takes over if the coordinator's fails
  --budget <dollars>        the most this may cost, at the vendors' list prices for their APIs
  --reviewer <name>         who reviews: claude, codex or a model as <provider>/<model>
                            (default: the agents review each other)
  --coordinator-url <url>   another address for that provider's API
  --parallel <n>            for dichestra eval: attempts at the same time (default 1)
  --yes                     start the agents without asking. Never merges into your branch
  --no-merge                stop when the agents finish
  --port <n>                port for dichestra ui (default: any free one)
  -h, --help                show this help

What you choose in the "Models" panel of dichestra ui is remembered for this project and
used by all commands. These options are for one time only.

With claude or codex as the coordinator you need no API key. Your plan or sign-in there is
used. Other models need their provider's API key: ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY,
XAI_API_KEY, DASHSCOPE_API_KEY or OPENROUTER_API_KEY. Put DICHESTRA_ in front of the name,
as in DICHESTRA_OPENAI_API_KEY, to keep a key away from the agents. An address from
--coordinator-url gets only the key in DICHESTRA_API_KEY.

With ANTHROPIC_ADMIN_KEY or OPENAI_ADMIN_KEY, dichestra ui also shows what your organization
spent with that vendor this month. The agents never get these keys.

DICHESTRA_CLAUDE_BIN, DICHESTRA_CODEX_BIN and DICHESTRA_DOCKER_BIN override which programs
are run.
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      claude: { type: "string" },
      codex: { type: "string" },
      both: { type: "string" },
      timeout: { type: "string", default: "15" },
      "max-turns": { type: "string" },
      base: { type: "string" },
      "claude-model": { type: "string" },
      "codex-model": { type: "string" },
      "claude-easy-model": { type: "string" },
      "codex-easy-model": { type: "string" },
      coordinator: { type: "string" },
      backup: { type: "string" },
      budget: { type: "string" },
      reviewer: { type: "string" },
      "coordinator-url": { type: "string" },
      yes: { type: "boolean", default: false },
      port: { type: "string" },
      parallel: { type: "string", default: "1" },
      "no-merge": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (positionals[0] === "facts") {
    await printFacts(positionals.slice(1).join(" "));
    return 0;
  }
  const goal = positionals[0] === "goal" ? positionals.slice(1).join(" ").trim() : "";
  const paths = positionals[0] === "audit" ? positionals.slice(1) : [];
  const ui = positionals.length === 1 && positionals[0] === "ui";
  const command = positionals[0];
  const evals = command === "eval" || command === "replay";
  if (
    !goal &&
    !ui &&
    !evals &&
    paths.length === 0 &&
    (positionals.length !== 1 || positionals[0] !== "run")
  ) {
    process.stderr.write(HELP);
    return 2;
  }
  if (
    (goal || ui || evals || paths.length > 0) &&
    (values.both ?? values.claude ?? values.codex) !== undefined
  ) {
    throw new Error(
      "--claude, --codex and --both belong to dichestra run. A goal is split for you",
    );
  }
  if (values.both !== undefined && (values.claude !== undefined || values.codex !== undefined)) {
    throw new Error("Use --both, or --claude and --codex, but not together");
  }

  const { coordinator, reviewer, "coordinator-url": baseURL } = values;
  if (baseURL && !coordinator) throw new Error("--coordinator-url needs --coordinator as well");
  const providers = await ProviderStore.open(
    baseURL && coordinator ? { redirect: { id: splitName(coordinator).provider, baseURL } } : {},
  );
  const overrides: TeamChange[] = [];
  if (coordinator) overrides.push({ planner: coordinator });
  if (values.backup) overrides.push({ backup: values.backup });
  if (values.budget) overrides.push({ budgetUsd: positive("--budget", values.budget) });
  if (reviewer) overrides.push({ reviewer });
  for (const agent of ["claude", "codex"] as const) {
    const model = values[`${agent}-model`];
    if (model) overrides.push({ agent, model });
    const easyModel = values[`${agent}-easy-model`];
    if (easyModel) overrides.push({ agent, easyModel });
  }
  const repo = await findRepoRoot(process.cwd());
  await excludeStateDir(repo);
  const team = await Team.open(repo, {
    adapters: {
      claude: claudeCodeAdapter(process.env.DICHESTRA_CLAUDE_BIN),
      codex: codexAdapter(process.env.DICHESTRA_CODEX_BIN),
    },
    ...{ providers, overrides, merge: !values["no-merge"] },
  });

  const limits: AgentLimits = { timeoutMs: positive("--timeout", values.timeout) * 60_000 };
  if (values["max-turns"] !== undefined) {
    limits.maxTurns = positive("--max-turns", values["max-turns"]);
    if (!Number.isInteger(limits.maxTurns)) throw new Error("--max-turns must be a whole number");
  }

  // Agents run in their own process groups, so Ctrl-C has to be passed on to them.
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);

  if (ui) {
    const server = await WebServer.start({
      repo,
      team,
      providers,
      limits,
      baseRef: values.base,
      merge: !values["no-merge"],
      accounts: { codexBinary: process.env.DICHESTRA_CODEX_BIN },
      ...(values.port ? { port: positive("--port", values.port) } : {}),
    });
    process.stdout.write(
      `Open ${server.url}\nThe link gives full control, so keep it to yourself. Ctrl-C stops Dichestra.\n`,
    );
    if (!controller.signal.aborted) await once(controller.signal, "abort");
    await server.close();
    return 0;
  }

  if (evals) {
    const options = {
      ...{ repo, team, limits, signal: controller.signal },
      ask: process.stdin.isTTY ? (question: string) => ask(question, controller) : undefined,
    };
    if (command === "replay") {
      return replayCommand(positionals[1], options, { coordinator, reviewer });
    }
    const parallel = positive("--parallel", values.parallel);
    if (!Number.isInteger(parallel)) throw new Error("--parallel must be a whole number");
    const budgetUsd = values.budget ? positive("--budget", values.budget) : undefined;
    return evalCommand(positionals.slice(1), {
      ...{ ...options, parallel, budgetUsd, yes: values.yes },
    });
  }

  if (paths.length > 0) {
    const result = await audit({
      ...{ cwd: repo, paths, limits, baseRef: values.base, signal: controller.signal },
      ...team.workers(),
      onEvent: printEvent,
      approve: async (plan) => {
        printPlan(plan);
        if (values.yes) return { type: "approve" };
        // Measuring is useful by itself, so without a terminal it just ends here.
        if (!process.stdin.isTTY) return { type: "cancel" };
        const answer = await ask("Start these agents? [y/N] ", controller);
        return { type: /^y(es)?$/i.test(answer ?? "") ? "approve" : "cancel" };
      },
    });
    const code = printGoalResult(result);
    if (result.merge && result.report && !result.cancelled) {
      await offerMerge(result.merge, result.report, controller);
    }
    return code;
  }

  if (goal) {
    if (!values.yes && !process.stdin.isTTY) {
      throw new Error("There is nobody to approve the plan here. Pass --yes to skip that");
    }
    const result = await coordinate({
      cwd: repo,
      goal,
      ...team.members(),
      limits,
      baseRef: values.base,
      signal: controller.signal,
      merge: !values["no-merge"],
      onEvent: printEvent,
      approve: async (plan) => {
        printPlan(plan);
        return values.yes ? { type: "approve" } : askAboutPlan(controller);
      },
    });
    const code = printGoalResult(result);
    if (result.merge && result.report && !result.cancelled) {
      await offerMerge(result.merge, result.report, controller);
    }
    return code;
  }

  const tasks = { claude: values.claude ?? values.both, codex: values.codex ?? values.both };
  const threads = (["claude", "codex"] as const).flatMap((id): ThreadSpec[] => {
    const { adapter, model } = team.agent(id);
    const prompt = tasks[id];
    return prompt ? [{ id, adapter, prompt, model }] : [];
  });
  if (threads.length === 0) throw new Error("Give at least one task. See dichestra --help");

  const baseCommit = await resolveCommit(repo, values.base ?? "HEAD");
  const session = startRun(repo);
  const spending = openBudget(team.budget(), session.log);
  const shared = { limits, spending, signal: controller.signal, onEvent: printEvent, session };
  // Two answers to one task are alternatives. Merging both would make no sense.
  const pipeline =
    values.both === undefined && !values["no-merge"]
      ? await Pipeline.open({
          ...{ ...shared, repo, baseCommit, reviewer: team.reviewer() },
          agents: [team.agent("claude"), team.agent("codex")],
        })
      : undefined;
  const report = await run({
    ...shared,
    cwd: repo,
    threads,
    baseRef: baseCommit,
    shareMemory: values.both === undefined,
    isAll: !pipeline,
    ...(pipeline ? { note: pipeline.promptNote } : {}),
  });
  const merge = await pipeline?.merge(threads, report);
  printReport(report);
  if (spending) printBudget(spending.budget.state);
  if (merge) {
    printMerge(merge);
    await offerMerge(merge, report, controller);
  }
  return succeeded(report, merge) ? 0 : 1;
}

function succeeded(report: RunReport, merge: MergeReport | undefined): boolean {
  return (
    report.threads.every((thread) => thread.status === "completed") &&
    (merge?.verdicts.every(({ status }) => status !== "rejected") ?? true)
  );
}

/** The user's branch changes only here, and only after a clear yes. */
async function offerMerge(
  { result }: MergeReport,
  report: RunReport,
  controller: AbortController,
): Promise<void> {
  if (!result || controller.signal.aborted) return;
  const repo = await findRepoRoot(process.cwd());
  const byHand = `To take it: git merge ${result.branch}\n`;
  process.stdout.write(
    `\nMerged work is on ${result.branch}.\nTo look at it: git diff ${report.baseCommit.slice(0, 8)} ${result.branch}\n`,
  );
  if (!process.stdin.isTTY || !(await isInCheckout(repo, report.baseCommit))) {
    process.stdout.write(byHand);
    return;
  }
  const answer = await ask("Merge it into your current branch? [y/N] ", controller);
  if (!/^y(es)?$/i.test(answer ?? "")) {
    process.stdout.write(`Your branch is unchanged. ${byHand}`);
    return;
  }
  try {
    await mergeIntoCheckout(repo, result.commit, `Merge Dichestra run ${report.runId}`);
    process.stdout.write("Merged.\n");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Your branch is unchanged, because git could not merge:\n${reason}\n`);
    process.stdout.write(byHand);
  }
}

/** Anything but a clear yes stops the run. Other text goes back to the coordinator. */
async function askAboutPlan(controller: AbortController): Promise<PlanDecision> {
  const answer = await ask("Start these agents? [y/N, or say what to change] ", controller);
  if (/^y(es)?$/i.test(answer ?? "")) return { type: "approve" };
  if (!answer || /^no?$/i.test(answer)) return { type: "cancel" };
  return { type: "change", feedback: answer };
}

/** Returns undefined on Ctrl-C or a closed terminal. */
async function ask(question: string, controller: AbortController): Promise<string | undefined> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  // readline takes over Ctrl-C while it waits.
  terminal.once("SIGINT", () => controller.abort());
  try {
    return (await terminal.question(question, { signal: controller.signal })).trim();
  } catch {
    return undefined;
  } finally {
    terminal.close();
  }
}

function printPlan(plan: Plan): void {
  const lines = ["", plan.summary];
  for (const task of plan.tasks) {
    const model = task.difficulty === "easy" ? ", cheaper model" : "";
    lines.push("", `${task.id} (${task.agent}${model}): ${task.title}`);
    lines.push(...task.goal.split("\n").map((line) => `  ${line}`));
    lines.push(`  Owns:      ${task.owns.join(", ")}`, `  Done when: ${task.done_when}`);
  }
  process.stdout.write(`${lines.join("\n")}\n\n`);
}

function printGoalResult(result: Omit<CoordinateResult, "usage"> & { usage?: Usage }): number {
  const { report, usage } = result;
  if (report) printReport(report);
  if (result.merge) printMerge(result.merge);
  if (result.cancelled) process.stdout.write("\nCancelled.\n");
  if (result.error) process.stderr.write(`\nStopped by a problem: ${result.error}\n`);
  if (usage)
    process.stdout.write(
      `\nCoordinator: ${usage.inputTokens} tokens in (${usage.cachedInputTokens} cached), ${usage.outputTokens} out\n`,
    );
  if (result.budget) printBudget(result.budget);
  if (!report) process.stdout.write(`Event log: ${result.logFile}\n`);
  if (result.text) process.stdout.write(`\n${result.text}\n`);
  const agentsDone = !report || succeeded(report, result.merge);
  return agentsDone && !result.cancelled && !result.error ? 0 : 1;
}

function printBudget({ limit, spent }: BudgetState): void {
  process.stdout.write(`\nBudget: ${dollars(spent)} of ${dollars(limit)} spent, by estimate\n`);
}

function positive(flag: string, value: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${flag} must be a positive number, got "${value}"`);
  }
  return number;
}

function printEvent(
  thread: string,
  event: AgentEvent | MemoryEvent | PipelineEvent | Measured,
): void {
  if (event.type === "measured") {
    printMeasured(event);
    return;
  }
  const line = describe(event);
  if (line) process.stdout.write(`[${thread}] ${line}\n`);
}

function printMeasured({ when, coverage, mutants, unsafe }: Measured): void {
  const lines = [
    "",
    `${when === "before" ? "As it is now" : "With the new work"}: ${score(mutants)}`,
  ];
  if (mutants.total > mutants.tested) {
    lines.push(`Tried ${mutants.tested} of ${mutants.total} possible changes, to save time.`);
  }
  const missed = Map.groupBy(mutants.survivors, ({ file }) => file);
  for (const { file, lines: all, covered } of coverage) {
    const count = missed.get(file)?.length ?? 0;
    lines.push(
      `  ${file}: tests run ${covered} of ${number(all, "line")}, ${number(count, "change")} missed`,
    );
  }
  for (const { file, line, severity, problem, rule } of unsafe.filter(isSerious)) {
    lines.push(`  [${severity}] ${file}:${line}: ${firstLine(problem)} (${rule})`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function describe(event: AgentEvent | MemoryEvent | PipelineEvent): string {
  switch (event.type) {
    case "message":
      return firstLine(event.text);
    case "tool":
      return firstLine(`${event.name} ${event.detail}`);
    case "warning":
      return `warning: ${firstLine(event.message)}`;
    case "switched":
      return firstLine(`${event.to} takes over from ${event.from}: ${event.reason}`);
    case "task_updated":
      return `task ${event.task.id} is ${event.task.status}`;
    case "fact_added":
      return firstLine(`fact ${event.fact.id}: ${event.fact.content}`);
    case "message_sent":
      return firstLine(`to ${event.to}: ${event.message.summary}`);
    case "check":
      return `${event.command}: ${event.ok ? "passed" : "failed"} in ${(event.durationMs / 1000).toFixed(1)}s`;
    case "proof":
      return firstLine(event.text);
    case "review":
      return `reviewed by ${event.reviewer}: ${describeFindings(event.findings)}`;
    case "conflict":
      return `conflicts with merged work in ${event.files.join(", ")}`;
    case "verdict":
      return firstLine(
        `${event.status === "merged" ? "ready" : event.status}${event.reason ? `: ${event.reason}` : ""}`,
      );
    default:
      return "";
  }
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

async function printFacts(query: string): Promise<void> {
  const file = memoryFile(await findRepoRoot(process.cwd()));
  if (!existsSync(file)) {
    process.stdout.write("Nothing remembered yet.\n");
    return;
  }
  const store = new MemoryStore(file);
  const facts = store.searchFacts(query, 50);
  store.close();
  for (const { id, content, source, author, runId } of facts) {
    process.stdout.write(`${id}. ${content}\n   ${source} (${author}, run ${runId})\n`);
  }
  if (facts.length === 0) process.stdout.write("No matching facts.\n");
}

function printReport(report: RunReport): void {
  const lines = ["", `Run ${report.runId} from ${report.baseCommit.slice(0, 8)}`];
  if (report.uncommittedChanges) {
    lines.push("Note: your checkout has uncommitted changes, which the agents did not see.");
  }
  for (const thread of report.threads) lines.push("", ...threadLines(thread));
  if (report.overlaps.length > 0) {
    lines.push("", "Changed by more than one agent, so a merge may conflict:");
    for (const { file, threads } of report.overlaps)
      lines.push(`  ${file} (${threads.join(", ")})`);
  }
  lines.push("", `Event log: ${report.logFile}`, "");
  process.stdout.write(lines.join("\n"));
}

function printMerge({ verdicts, extraWork, checked }: MergeReport): void {
  const lines = [""];
  if (!checked) {
    lines.push("No check was run, because there is no dichestra.json. Only the reviews were done.");
  }
  for (const { id, status, reason, findings, adaptedBy } of verdicts) {
    // Nothing is in the user's branch yet, so "merged" would mislead here.
    lines.push(`${id}: ${status === "merged" ? "ready" : status}${reason ? `. ${reason}` : ""}`);
    if (adaptedBy) lines.push(`  ${adaptedBy} changed it to fit with the work merged before it`);
    for (const { severity, location, problem } of findings) {
      lines.push(`  [${severity}] ${location}: ${firstLine(problem)}`);
    }
  }
  if (extraWork.length > 0) lines.push("", "Reviews and fixes also used:");
  for (const { thread, kind, agent, usage, costUsd } of extraWork) {
    const tokens = usage
      ? `${usage.inputTokens} tokens in (${usage.cachedInputTokens} cached), ${usage.outputTokens} out`
      : "tokens not reported";
    const cost = costUsd === null ? "" : `, $${costUsd.toFixed(4)} (agent's own estimate)`;
    lines.push(`  ${thread} ${kind}, ${agent}: ${tokens}${cost}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function describeFindings(findings: Finding[]): string {
  const blocking = findings.filter(({ severity }) => severity === "blocking").length;
  return `${blocking} blocking, ${findings.length - blocking} minor`;
}

function threadLines(thread: ThreadReport): string[] {
  const name = thread.id === "claude" || thread.id === "codex" ? "" : `${thread.id}, `;
  const lines = [
    `${name}${thread.agent}: ${thread.status} in ${(thread.durationMs / 1000).toFixed(1)}s`,
  ];
  if (thread.status !== "completed") lines.push(`  Reason:   ${firstLine(thread.text)}`);
  if (thread.usage) {
    const { inputTokens, cachedInputTokens, outputTokens } = thread.usage;
    lines.push(`  Tokens:   ${inputTokens} in (${cachedInputTokens} cached), ${outputTokens} out`);
  } else {
    lines.push("  Tokens:   not reported");
  }
  if (thread.unreadMessages > 0) {
    lines.push(`  Unread:   ${thread.unreadMessages} message(s) arrived after it last checked`);
  }
  if (thread.outsideOwnership.length > 0) {
    lines.push(`  Outside its paths: ${thread.outsideOwnership.join(", ")}`);
  }
  lines.push(
    `  Cost:     ${thread.costUsd === null ? "not reported" : `$${thread.costUsd.toFixed(4)} (agent's own estimate)`}`,
    `  Files:    ${thread.files.length === 0 ? "none changed" : thread.files.join(", ")}`,
    `  Branch:   ${thread.worktree.branch}`,
    `  Worktree: ${thread.worktree.path}`,
    `  Patch:    ${thread.patchFile}`,
  );
  return lines;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
