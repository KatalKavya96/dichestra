#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { claudeCodeAdapter } from "./agents/claude-code.js";
import { codexAdapter } from "./agents/codex.js";
import type { AgentEvent, AgentLimits } from "./agents/types.js";
import type { MemoryEvent } from "./memory/server.js";
import { MemoryStore } from "./memory/store.js";
import { memoryFile, type RunReport, run, type ThreadReport, type ThreadSpec } from "./run.js";
import { findRepoRoot } from "./worktree.js";

const HELP = `Run Claude Code and Codex side by side on the current repository.

Usage:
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
  -h, --help                show this help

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
  if (positionals.length !== 1 || positionals[0] !== "run") {
    process.stderr.write(HELP);
    return 2;
  }
  if (values.both !== undefined && (values.claude !== undefined || values.codex !== undefined)) {
    throw new Error("Use --both, or --claude and --codex, but not together");
  }

  const threads: ThreadSpec[] = [];
  const claudeTask = values.claude ?? values.both;
  const codexTask = values.codex ?? values.both;
  if (claudeTask) {
    threads.push({
      id: "claude",
      adapter: claudeCodeAdapter(process.env.DICHESTRA_CLAUDE_BIN),
      prompt: claudeTask,
      ...(values["claude-model"] ? { model: values["claude-model"] } : {}),
    });
  }
  if (codexTask) {
    threads.push({
      id: "codex",
      adapter: codexAdapter(process.env.DICHESTRA_CODEX_BIN),
      prompt: codexTask,
      ...(values["codex-model"] ? { model: values["codex-model"] } : {}),
    });
  }
  if (threads.length === 0) throw new Error("Give at least one task. See dichestra --help");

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
  const lines = [`${thread.agent}: ${thread.status} in ${(thread.durationMs / 1000).toFixed(1)}s`];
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
