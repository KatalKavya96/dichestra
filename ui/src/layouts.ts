import type { DockviewApi } from "dockview-react";
import { newestRun, type Run, type Runs } from "./model.js";
import type { ThreadParams } from "./panels/thread.js";

export const LAYOUTS = {
  chat: "Chat and usage",
  watch: "Watch the agents",
  decide: "Review and decide",
  debug: "Look into a problem",
} as const;
export type Layout = keyof typeof LAYOUTS;

export const FIXED_PANELS = {
  chat: "Chat",
  board: "Tasks",
  audit: "Audit",
  evals: "Evals",
  approvals: "Needs you",
  meter: "Usage",
  models: "Models",
  accounts: "Accounts",
} as const;
export type FixedPanel = keyof typeof FIXED_PANELS;

export const fixed = (id: FixedPanel) => ({ id, component: id, title: FIXED_PANELS[id] });
export const threadPanel = (runId: string, threadId: string) => ({
  ...{ id: `thread:${runId}:${threadId}`, component: "thread", title: threadId },
  params: { runId, threadId },
});
export const diffPanel = (runId: string, threadId: string) => ({
  ...{ id: `diff:${runId}:${threadId}`, component: "diff", params: { runId, threadId } },
  title: `Diff: ${threadId === "integration" ? "merged work" : threadId}`,
});
export const tracePanel = (runId: string) => ({
  ...{ id: `trace:${runId}`, component: "trace", title: "Trace", params: { runId } },
});

const PER_ROW = 3;

export interface Panel {
  id: string;
  component: string;
  title: string;
  params?: ThreadParams | { runId: string };
  initialWidth?: number;
  initialHeight?: number;
}

/** Replaces all panels. What a layout shows depends on how far the newest run is. */
export function arrange(dock: DockviewApi, layout: Layout, runs: Runs): void {
  const run = newestRun(runs);
  const width = dock.width || 1200;
  const height = dock.height || 800;
  const add = (panel: Panel, from?: string, direction: "right" | "below" = "right") =>
    dock.addPanel({
      ...panel,
      ...(from ? { position: { referencePanel: from, direction } } : {}),
    });
  dock.clear();
  switch (layout) {
    case "chat":
      add(fixed("chat"));
      add({ ...fixed("meter"), initialWidth: Math.round(width * 0.4) }, "chat");
      break;
    case "watch": {
      add(fixed("board"));
      const threads = run?.threadIds.map((id) => threadPanel(run.id, id)) ?? [];
      if (!threads.length) add(fixed("chat"), "board", "below");
      const rows: Panel[][] = [];
      for (let start = 0; start < threads.length; start += PER_ROW) {
        rows.push(threads.slice(start, start + PER_ROW));
      }
      // First one panel per row, over the full width, and then the others beside it.
      rows.forEach(([first], index) => {
        if (!first) return;
        const initialHeight = Math.round((height * 0.7 * (rows.length - index)) / rows.length);
        add({ ...first, initialHeight }, rows[index - 1]?.[0]?.id ?? "board", "below");
      });
      for (const row of rows) {
        row.slice(1).forEach((thread, index) => {
          const initialWidth = Math.round((width * (row.length - index - 1)) / row.length);
          add({ ...thread, initialWidth }, row[index]?.id);
        });
      }
      break;
    }
    case "decide":
      add(fixed("approvals"));
      if (run?.merge?.result) {
        const diff = diffPanel(run.id, "integration");
        add({ ...diff, initialWidth: Math.round(width * 0.6) }, "approvals");
      } else add(fixed("board"), "approvals");
      break;
    case "debug": {
      add(fixed("chat"));
      if (!run) break;
      add({ ...tracePanel(run.id), initialHeight: Math.round(height * 0.5) }, "chat", "below");
      const suspect = suspectOf(run);
      if (suspect) add(threadPanel(run.id, suspect), "chat");
    }
  }
}

/** The task to look at first when something went wrong. */
function suspectOf(run: Run): string | undefined {
  const bad = run.threadIds.find((id) =>
    ["failed", "rejected"].includes(run.threads[id]?.status ?? ""),
  );
  return bad ?? run.threadIds[0];
}
