import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { EarlierGoal } from "../coordinator/coordinate.js";
import { EventLog, type LogEntry } from "../event-log.js";
import { logFile } from "../run.js";
import { STATE_DIR } from "../worktree.js";

/** Past runs that are loaded when the interface starts. */
const PAST_RUNS = 10;
const EARLIER_GOALS = 5;
const MAX_ANSWER = 2_000;

/** One log entry, with the run it belongs to. This is all the browser ever gets. */
export interface HubEntry extends Omit<LogEntry, "raw"> {
  runId: string;
}

/**
 * Every entry the browser should see, in the order it happened. Each browser reads it with
 * a position of its own. One that is slow or was disconnected is simply further behind, so
 * nothing has to be queued for it.
 */
export class Hub {
  /** Positions mean nothing after a restart. The browser compares this to find out. */
  readonly boot = randomUUID();
  private readonly entries: HubEntry[] = [];
  private readonly waiting = new Set<() => void>();

  private constructor(private readonly repo: string) {}

  /** Loads recent runs from their logs, so the chat is still there after a restart. */
  static async open(repo: string): Promise<Hub> {
    const hub = new Hub(repo);
    const names = await readdir(path.join(repo, STATE_DIR, "runs")).catch(() => []);
    // Run ids start with the time, so sorting them puts the oldest first.
    for (const runId of names.sort().slice(-PAST_RUNS)) {
      const text = await readFile(logFile(repo, runId), "utf8").catch(() => "");
      const entries = text.split("\n").flatMap(parseEntry);
      for (const entry of entries) hub.push(runId, entry);
      const goalRun = entries.some(({ type }) => type === "goal");
      const ended = entries.some(({ type }) => type === (goalRun ? "finished" : "run_finished"));
      if (entries.length > 0 && !ended) {
        // Dichestra was killed, or the run belongs to another terminal. Not saved to the log.
        const seq = (entries.at(-1)?.seq ?? 0) + 1;
        const data = { status: "interrupted" };
        hub.push(runId, { seq, at: "", thread: "coordinator", type: "finished", data });
      }
    }
    return hub;
  }

  readonly push = (runId: string, entry: LogEntry): void => {
    this.entries.push({ runId, ...withoutBulk(entry) });
    for (const resume of [...this.waiting]) resume();
  };

  /** Adds to the log of a run that has ended. */
  append(runId: string, type: string, data: unknown): void {
    const last = this.entries.findLast((entry) => entry.runId === runId);
    const next = (last?.seq ?? -1) + 1;
    const log = new EventLog(logFile(this.repo, runId), (entry) => this.push(runId, entry), next);
    log.append(null, type, data);
  }

  find(runId: string, type: string): HubEntry | undefined {
    return this.entries.findLast((entry) => entry.runId === runId && entry.type === type);
  }

  /** The most recent entry of a type from any run. */
  latest(type: string): HubEntry | undefined {
    return this.entries.findLast((entry) => entry.type === type);
  }

  /** One complete entry, with everything that is too large to send for each of them. */
  async full(runId: string, seq: number): Promise<LogEntry | undefined> {
    // Only runs we know become part of a path.
    if (!this.entries.some((entry) => entry.runId === runId)) return undefined;
    const text = await readFile(logFile(this.repo, runId), "utf8").catch(() => "");
    return text
      .split("\n")
      .flatMap(parseEntry)
      .find((entry) => entry.seq === seq);
  }

  slice(from: number, limit: number): HubEntry[] {
    return this.entries.slice(from, from + limit);
  }

  get length(): number {
    return this.entries.length;
  }

  /** Resolves when there is something after `position`, or when the signal aborts. */
  waitFor(position: number, signal: AbortSignal): Promise<void> {
    if (this.entries.length > position || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.waiting.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.waiting.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** What was said before, for a coordinator that starts fresh with every goal. */
  conversation(): EarlierGoal[] {
    const goals = this.entries.filter(({ type }) => type === "goal").slice(-EARLIER_GOALS);
    return goals.map(({ runId, data }) => {
      const answer = this.entries.findLast(
        (entry) =>
          entry.runId === runId && entry.thread === "coordinator" && entry.type === "message",
      );
      return {
        goal: (data as { goal: string }).goal,
        answer: ((answer?.data as { text?: string })?.text ?? "").slice(0, MAX_ANSWER),
        accepted: this.find(runId, "accepted") !== undefined,
      };
    });
  }
}

/** Prompts and outputs can be huge, and the browser needs them only when one is opened. */
const BULK: Record<string, string[]> = {
  tool_result: ["output"],
  work_started: ["prompt"],
  instructions: ["system", "prompt"],
};

function withoutBulk({ raw: _, ...entry }: LogEntry): Omit<LogEntry, "raw"> {
  const bulk = BULK[entry.type];
  if (!bulk) return entry;
  const data = Object.entries(entry.data as object).filter(([key]) => !bulk.includes(key));
  return { ...entry, data: Object.fromEntries(data) };
}

/** The last line can be cut off if the process was killed while writing it. */
function parseEntry(line: string): LogEntry[] {
  if (!line) return [];
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
}
