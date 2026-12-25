import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { runWithHandoff } from "./agents/handoff.js";
import type { AgentOutcome, RunAgentOptions } from "./agents/process.js";
import type { Agent, AgentAdapter, AgentEvent, AgentLimits } from "./agents/types.js";
import type { Spending } from "./budget/spending.js";
import { EventLog, type LogEntry } from "./event-log.js";
import { brief } from "./memory/briefing.js";
import { type MemoryEvent, MemoryServer } from "./memory/server.js";
import { MemoryStore } from "./memory/store.js";
import { filesOutside } from "./ownership.js";
import { freePorts } from "./ports.js";
import {
  addWorktree,
  type Changes,
  collectChanges,
  excludeStateDir,
  findRepoRoot,
  hasUncommittedChanges,
  removeWorktree,
  resolveCommit,
  STATE_DIR,
  type Worktree,
} from "./worktree.js";

/** Facts put in the prompt up front. Agents search for the rest. */
const BRIEFING_FACTS = 5;

export interface ThreadSpec {
  id: string;
  adapter: AgentAdapter;
  prompt: string;
  model?: string | undefined;
  /** Who corrects the work if it is not good enough. Defaults to the same agent and model. */
  fixer?: Agent;
  /** What the board calls the task. Defaults to the prompt. */
  title?: string;
  /** Paths this thread may change. Changes elsewhere are reported, not prevented. */
  owns?: string[];
}

/** The identity and log of a run, for callers that record events before the agents start. */
export interface RunSession {
  runId: string;
  dir: string;
  log: EventLog;
}

export function startRun(
  repo: string,
  onAppend?: (runId: string, entry: LogEntry) => void,
): RunSession {
  const runId = createRunId();
  const dir = path.join(repo, STATE_DIR, "runs", runId);
  const log = new EventLog(logFile(repo, runId), (entry) => onAppend?.(runId, entry));
  return { runId, dir, log };
}

export function logFile(repo: string, runId: string): string {
  return path.join(repo, STATE_DIR, "runs", runId, "events.jsonl");
}

export interface RunOptions {
  cwd: string;
  threads: ThreadSpec[];
  limits: AgentLimits;
  /**
   * Lets the agents share memory. Leave it off when they compete on one task: attempts
   * that can see each other are no longer independent.
   */
  shareMemory?: boolean;
  baseRef?: string;
  session?: RunSession;
  /** Everyone who may finish what another agent could not. Without it, failed is failed. */
  others?: Agent[];
  spending?: Spending | undefined;
  /** No review follows, so the agents may use the whole budget. */
  isAll?: boolean;
  /** Added to the end of every agent's prompt. */
  note?: string;
  signal?: AbortSignal;
  onEvent?: (threadId: string, event: AgentEvent | MemoryEvent) => void;
}

export interface ThreadReport extends AgentOutcome {
  id: string;
  agent: string;
  /** Who finished it, which can be another agent than the one that started. */
  by: Agent;
  worktree: Worktree;
  files: string[];
  /** Changed files that the thread did not own. */
  outsideOwnership: string[];
  patchFile: string;
  /** Messages that arrived but that the agent never read. */
  unreadMessages: number;
}

export interface RunReport {
  runId: string;
  baseCommit: string;
  /** True when the user's checkout had edits that the agents could not see. */
  uncommittedChanges: boolean;
  logFile: string;
  threads: ThreadReport[];
  /** Files changed by more than one thread, which is where a merge may conflict. */
  overlaps: { file: string; threads: string[] }[];
}

/** Runs every thread in parallel, each in its own worktree cut from the same commit. */
export async function run(options: RunOptions): Promise<RunReport> {
  const { threads, limits, signal, onEvent, spending, others = [] } = options;
  // First of all, so that a budget that is too small leaves nothing behind.
  const holds = spending?.budget.shares(threads.length, options.isAll ? 1 : undefined);
  const repo = await findRepoRoot(options.cwd);
  const baseCommit = await resolveCommit(repo, options.baseRef ?? "HEAD");
  await excludeStateDir(repo);
  const uncommittedChanges = await hasUncommittedChanges(repo);

  const { runId, dir: runDir, log } = options.session ?? startRun(repo);
  log.append(null, "run_started", { schemaVersion: 1, runId, baseCommit, limits });

  const worktrees = await addWorktrees(repo, runId, baseCommit, threads);
  // Agents may start servers, and would otherwise fight over the project's usual port.
  const ports = await freePorts(threads.length);
  const memory = options.shareMemory
    ? await openMemory(repo, runId, threads, (id, event) => {
        log.append(id, event.type, event);
        onEvent?.(id, event);
      }).catch(async (error: unknown) => {
        for (const worktree of worktrees) await removeWorktree(repo, worktree);
        throw error;
      })
    : undefined;

  const reports = await Promise.all(
    threads.map(async (thread, index): Promise<ThreadReport> => {
      const worktree = worktrees[index] as Worktree;
      const task = memory?.prompts.get(thread.id) ?? thread.prompt;
      const prompt = options.note ? `${task}\n\n${options.note}` : task;
      log.append(thread.id, "thread_started", {
        agent: thread.adapter.id,
        label: thread.adapter.label,
        ...(thread.title ? { title: thread.title } : {}),
        prompt,
        model: thread.model ?? null,
        worktree,
      });
      const emit = (event: AgentEvent, raw?: unknown) => {
        log.append(thread.id, event.type, event, raw);
        onEvent?.(thread.id, event);
      };
      if (limits.maxTurns !== undefined && !thread.adapter.capabilities.maxTurns) {
        emit({
          type: "warning",
          message: `${thread.adapter.label} cannot limit turns, so only the time limit applies`,
        });
      }

      const mcp = memory && { name: "dichestra", ...memory.server.connection(thread.id) };
      const job = { prompt, cwd: worktree.path, limits, ...(mcp ? { mcp } : {}) };
      const agentOptions: RunAgentOptions = { onEvent: emit, env: { PORT: String(ports[index]) } };
      if (signal) agentOptions.signal = signal;
      const { adapter, model } = thread;
      const handoff = { spending, hold: holds?.[index], others };
      const { outcome: ended, by } = await runWithHandoff(
        { adapter, model },
        job,
        agentOptions,
        handoff,
      );
      let outcome = ended;
      memory?.server.finish(thread.id);
      const unreadMessages = memory?.server.unread(thread.id) ?? 0;

      // Collected for failed runs too: partial work is still worth seeing.
      const patchFile = path.join(runDir, `${thread.id}.patch`);
      let changes: Changes = { patch: "", files: [] };
      try {
        changes = await collectChanges(worktree);
      } catch (error) {
        // Say, an agent that broke its own checkout. The other threads keep running.
        const reason = error instanceof Error ? error.message : String(error);
        outcome = { ...outcome, status: "failed", text: `Could not collect changes: ${reason}` };
      }
      await writeFile(patchFile, changes.patch);
      const outsideOwnership = thread.owns ? filesOutside(thread.owns, changes.files) : [];
      log.append(thread.id, "thread_finished", {
        ...outcome,
        files: changes.files,
        outsideOwnership,
        patchFile,
        unreadMessages,
      });
      return {
        ...outcome,
        id: thread.id,
        agent: by.adapter.label,
        by,
        worktree,
        files: changes.files,
        outsideOwnership,
        patchFile,
        unreadMessages,
      };
    }),
  );

  await memory?.close();

  const overlaps = findOverlaps(reports);
  log.append(null, "run_finished", { overlaps });
  return { runId, baseCommit, uncommittedChanges, logFile: log.file, threads: reports, overlaps };
}

/** Opens the project's memory for a run and puts each thread's task on the board. */
async function openMemory(
  repo: string,
  runId: string,
  threads: ThreadSpec[],
  onEvent: (threadId: string, event: MemoryEvent) => void,
) {
  const store = new MemoryStore(memoryFile(repo));
  try {
    for (const thread of threads) {
      store.createTask(runId, thread.title ?? thread.prompt, thread.id, thread.owns);
    }
    const tasks = store.listTasks(runId);
    const prompts = new Map(
      threads.map(({ id, prompt }) => {
        const facts = store.searchFacts(prompt, BRIEFING_FACTS);
        return [id, brief({ thread: id, tasks, facts, prompt })];
      }),
    );
    const ids = threads.map((thread) => thread.id);
    const server = await MemoryServer.start({ store, runId, threads: ids, onEvent });
    const close = async () => {
      await server.close();
      store.close();
    };
    return { server, prompts, close };
  } catch (error) {
    store.close();
    throw error;
  }
}

export function memoryFile(repo: string): string {
  return path.join(repo, STATE_DIR, "memory.db");
}

/** Creates all worktrees before any agent starts, and undoes them if one fails. */
async function addWorktrees(
  repo: string,
  runId: string,
  baseCommit: string,
  threads: ThreadSpec[],
): Promise<Worktree[]> {
  const created: Worktree[] = [];
  try {
    for (const thread of threads) {
      created.push(await addWorktree(repo, runId, thread.id, baseCommit));
    }
    return created;
  } catch (error) {
    for (const worktree of created) await removeWorktree(repo, worktree);
    throw error;
  }
}

export function findOverlaps(threads: { id: string; files: string[] }[]): RunReport["overlaps"] {
  const owners = new Map<string, string[]>();
  for (const { id, files } of threads) {
    for (const file of files) owners.set(file, [...(owners.get(file) ?? []), id]);
  }
  return [...owners]
    .filter(([, ids]) => ids.length > 1)
    .map(([file, ids]) => ({ file, threads: ids }));
}

function createRunId(): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}
