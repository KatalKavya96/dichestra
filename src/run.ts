import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { type AgentOutcome, type RunAgentOptions, runAgent } from "./agents/process.js";
import type { AgentAdapter, AgentEvent, AgentJob, AgentLimits } from "./agents/types.js";
import { EventLog } from "./event-log.js";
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

export interface ThreadSpec {
  id: string;
  adapter: AgentAdapter;
  prompt: string;
  model?: string;
}

export interface RunOptions {
  cwd: string;
  threads: ThreadSpec[];
  limits: AgentLimits;
  baseRef?: string;
  signal?: AbortSignal;
  onEvent?: (threadId: string, event: AgentEvent) => void;
}

export interface ThreadReport extends AgentOutcome {
  id: string;
  agent: string;
  worktree: Worktree;
  files: string[];
  patchFile: string;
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
  const { threads, limits, signal, onEvent } = options;
  const repo = await findRepoRoot(options.cwd);
  const baseCommit = await resolveCommit(repo, options.baseRef ?? "HEAD");
  await excludeStateDir(repo);
  const uncommittedChanges = await hasUncommittedChanges(repo);

  const runId = createRunId();
  const runDir = path.join(repo, STATE_DIR, "runs", runId);
  const log = new EventLog(path.join(runDir, "events.jsonl"));
  log.append(null, "run_started", { schemaVersion: 1, runId, baseCommit, limits });

  const worktrees = await addWorktrees(repo, runId, baseCommit, threads);

  const reports = await Promise.all(
    threads.map(async (thread, index): Promise<ThreadReport> => {
      const worktree = worktrees[index] as Worktree;
      log.append(thread.id, "thread_started", {
        agent: thread.adapter.id,
        prompt: thread.prompt,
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

      const job: AgentJob = { prompt: thread.prompt, cwd: worktree.path, limits };
      if (thread.model) job.model = thread.model;
      const agentOptions: RunAgentOptions = { onEvent: emit };
      if (signal) agentOptions.signal = signal;
      let outcome = await runAgent(thread.adapter, job, agentOptions);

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
      log.append(thread.id, "thread_finished", { ...outcome, files: changes.files, patchFile });
      return {
        ...outcome,
        id: thread.id,
        agent: thread.adapter.label,
        worktree,
        files: changes.files,
        patchFile,
      };
    }),
  );

  const overlaps = findOverlaps(reports);
  log.append(null, "run_finished", { overlaps });
  return { runId, baseCommit, uncommittedChanges, logFile: log.file, threads: reports, overlaps };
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
