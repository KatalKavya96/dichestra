#!/usr/bin/env node
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { claudeCodeAdapter } from "./agents/claude-code.js";
import { codexAdapter } from "./agents/codex.js";
import type { AgentEvent, AgentLimits } from "./agents/types.js";
import { type CoordinateResult, coordinate, type PlanDecision } from "./coordinator/coordinate.js";
import type { Plan } from "./coordinator/plan.js";
import type { MemoryEvent } from "./memory/server.js";
import { MemoryStore } from "./memory/store.js";
import { createModel, DEFAULT_COORDINATOR } from "./models/providers.js";
import { memoryFile, type RunReport, run, type ThreadReport, type ThreadSpec } from "./run.js";
import { findRepoRoot } from "./worktree.js";

const HELP = `Run Claude Code and Codex side by side on the current repository.

Usage:
  dichestra goal "<goal>"                            a coordinator plans the work, you
                                                     approve it, then the agents run
  dichestra run --claude "<task>" --codex "<task>"   split: each agent gets its own task
                                                     and they share memory
  dichestra run --both "<task>"                      compete: both get the same task
                                                     and work independently
  dichestra facts [query]                            show what the project remembers

Options:
  --timeout <minutes>       stop an agent after this long (default 15)
  --max-turns <n>           turn limit, for agents that support one (Claude Code)
  --base <ref>              commit the worktrees start from (default HEAD)
  --claude-model <name>     model for Claude Code
  --codex-model <name>      model for Codex
  --coordinator <name>      model that plans, as <provider>/<model>
                            (default anthropic/claude-opus-5-6)
  --coordinator-url <url>   another address for that provider's API
  --yes                     start the agents without asking
  -h, --help                show this help

The coordinator needs an API key: ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY,
XAI_API_KEY, DASHSCOPE_API_KEY or OPENROUTER_API_KEY, to match its provider. Use
DICHESTRA_API_KEY instead to keep the key away from the agents.

DICHESTRA_CLAUDE_BIN and DICHESTRA_CODEX_BIN override which programs are run.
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
      coordinator: { type: "string", default: DEFAULT_COORDINATOR },
      "coordinator-url": { type: "string" },
      yes: { type: "boolean", default: false },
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
  if (!goal && (positionals.length !== 1 || positionals[0] !== "run")) {
    process.stderr.write(HELP);
    return 2;
  }
  if (goal && (values.both ?? values.claude ?? values.codex) !== undefined) {
    throw new Error(
      "--claude, --codex and --both belong to dichestra run. A goal is split for you",
    );
  }
  if (values.both !== undefined && (values.claude !== undefined || values.codex !== undefined)) {
    throw new Error("Use --both, or --claude and --codex, but not together");
  }

  const agents = {
    claude: {
      adapter: claudeCodeAdapter(process.env.DICHESTRA_CLAUDE_BIN),
      model: values["claude-model"],
    },
    codex: {
      adapter: codexAdapter(process.env.DICHESTRA_CODEX_BIN),
      model: values["codex-model"],
    },
  };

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

  if (goal) {
    if (!values.yes && !process.stdin.isTTY) {
      throw new Error("There is nobody to approve the plan here. Pass --yes to skip that");
    }
    const result = await coordinate({
      cwd: process.cwd(),
      goal,
      model: createModel(values.coordinator, { baseURL: values["coordinator-url"] }),
      agents,
      limits,
      baseRef: values.base,
      signal: controller.signal,
      onEvent: printEvent,
      approve: async (plan) => {
        printPlan(plan);
        return values.yes ? { type: "approve" } : askAboutPlan(controller);
      },
    });
    return printGoalResult(result);
  }

  const tasks = { claude: values.claude ?? values.both, codex: values.codex ?? values.both };
  const threads = (["claude", "codex"] as const).flatMap((id): ThreadSpec[] => {
    const { adapter, model } = agents[id];
    const prompt = tasks[id];
    return prompt ? [{ id, adapter, prompt, ...(model ? { model } : {}) }] : [];
  });
  if (threads.length === 0) throw new Error("Give at least one task. See dichestra --help");

  const report = await run({
    cwd: process.cwd(),
    threads,
    limits,
    shareMemory: values.both === undefined,
    signal: controller.signal,
    onEvent: printEvent,
    ...(values.base ? { baseRef: values.base } : {}),
  });
  printReport(report);
  return report.threads.every((thread) => thread.status === "completed") ? 0 : 1;
}

/** Anything but a clear yes stops the run. Other text goes back to the coordinator. */
async function askAboutPlan(controller: AbortController): Promise<PlanDecision> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  // readline takes over Ctrl-C while it waits.
  terminal.once("SIGINT", () => controller.abort());
  try {
    const question = "Start these agents? [y/N, or say what to change] ";
    const answer = (await terminal.question(question, { signal: controller.signal })).trim();
    if (/^y(es)?$/i.test(answer)) return { type: "approve" };
    if (answer === "" || /^no?$/i.test(answer)) return { type: "cancel" };
    return { type: "change", feedback: answer };
  } catch {
    return { type: "cancel" }; // Ctrl-C or a closed terminal
  } finally {
    terminal.close();
  }
}

function printPlan(plan: Plan): void {
  const lines = ["", plan.summary];
  for (const task of plan.tasks) {
    lines.push("", `${task.id} (${task.agent}): ${task.title}`);
    lines.push(...task.goal.split("\n").map((line) => `  ${line}`));
    lines.push(`  Owns:      ${task.owns.join(", ")}`, `  Done when: ${task.done_when}`);
  }
  process.stdout.write(`${lines.join("\n")}\n\n`);
}

function printGoalResult(result: CoordinateResult): number {
  const { report, usage } = result;
  if (report) printReport(report);
  if (result.cancelled) process.stdout.write("\nCancelled.\n");
  if (result.error) process.stderr.write(`\nThe coordinator failed: ${result.error}\n`);
  process.stdout.write(
    `\nCoordinator: ${usage.inputTokens} tokens in (${usage.cachedInputTokens} cached), ${usage.outputTokens} out\n`,
  );
  if (!report) process.stdout.write(`Event log: ${result.logFile}\n`);
  if (result.text) process.stdout.write(`\n${result.text}\n`);
  const agentsDone = report?.threads.every((thread) => thread.status === "completed") ?? true;
  return agentsDone && !result.cancelled && !result.error ? 0 : 1;
}

function positive(flag: string, value: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${flag} must be a positive number, got "${value}"`);
  }
  return number;
}

function printEvent(thread: string, event: AgentEvent | MemoryEvent): void {
  const line = describe(event);
  if (line) process.stdout.write(`[${thread}] ${line}\n`);
}

function describe(event: AgentEvent | MemoryEvent): string {
  switch (event.type) {
    case "message":
      return firstLine(event.text);
    case "tool":
      return firstLine(`${event.name} ${event.detail}`);
    case "warning":
      return `warning: ${firstLine(event.message)}`;
    case "task_updated":
      return `task ${event.task.id} is ${event.task.status}`;
    case "fact_added":
      return firstLine(`fact ${event.fact.id}: ${event.fact.content}`);
    case "message_sent":
      return firstLine(`to ${event.to}: ${event.message.summary}`);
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
