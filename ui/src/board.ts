import { hasEnded, type Run, type ThreadStatus } from "./model.js";

export const COLUMNS = {
  planned: "To start",
  working: "Being built",
  review: "In review",
  ready: "Ready",
  out: "Not merged",
} as const;
export type Column = keyof typeof COLUMNS;

const COLUMN_OF: Record<ThreadStatus, Column> = {
  ...{ working: "working", fixing: "working", adapting: "working" },
  ...{ finished: "review", reviewing: "review" },
  merged: "ready",
  ...{ rejected: "out", failed: "out", unchanged: "out", stopped: "out" },
};

export interface Card {
  id: string;
  title: string;
  /** The name of the agent, or its id while the task has not started. */
  agent: string;
  /** Missing while the task has not started. */
  status?: ThreadStatus;
}

/**
 * The run's tasks by how far they are. Nothing can be moved by hand: a card is in "Ready"
 * because the check and the review said so, and dragging it there would not make it true.
 */
export function boardOf(run: Run): Record<Column, Card[]> {
  const board: Record<Column, Card[]> = {
    planned: [],
    working: [],
    review: [],
    ready: [],
    out: [],
  };
  for (const id of run.threadIds) {
    const thread = run.threads[id];
    if (!thread) continue;
    const { title, agent, status } = thread;
    // Work that nobody is going to review, as with `dichestra run --both`.
    const alone = status === "finished" && hasEnded(run);
    board[alone ? "out" : COLUMN_OF[status]].push({ id, title, agent, status });
  }
  if (run.threadIds.length > 0) return board;
  const latest = run.plans[Math.max(...Object.keys(run.plans).map(Number))];
  // A plan that was sent back or cancelled is not going to start.
  if (latest && (!latest.decision || latest.decision.type === "approve")) {
    board.planned = latest.plan.tasks.map(({ id, title, agent }) => ({ id, title, agent }));
  }
  return board;
}
