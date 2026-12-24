import { type DockviewApi, DockviewReact, themeLight } from "dockview-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import { AccountsPanel } from "./panels/accounts.js";
import { ApprovalsPanel } from "./panels/approvals.js";
import { ChatPanel } from "./panels/chat.js";
import { DiffPanel } from "./panels/diff.js";
import { MeterPanel } from "./panels/meter.js";
import { ModelsPanel } from "./panels/models.js";
import { ThreadPanel } from "./panels/thread.js";
import { TracePanel } from "./panels/trace.js";

const SCHEMA_VERSION = 1;
const SAVE_DELAY_MS = 500;

const components = {
  chat: ChatPanel,
  approvals: ApprovalsPanel,
  meter: MeterPanel,
  thread: ThreadPanel,
  diff: DiffPanel,
  trace: TracePanel,
  accounts: AccountsPanel,
  models: ModelsPanel,
};

export const FIXED_PANELS = {
  chat: "Chat",
  approvals: "Needs you",
  meter: "Usage",
  models: "Models",
  accounts: "Accounts",
} as const;
export type FixedPanel = keyof typeof FIXED_PANELS;

let dock: DockviewApi | undefined;

function defaultLayout(target: DockviewApi): void {
  target.clear();
  target.addPanel({ id: "chat", component: "chat", title: FIXED_PANELS.chat });
  target.addPanel({
    ...{ id: "meter", component: "meter", title: FIXED_PANELS.meter },
    position: { referencePanel: "chat", direction: "right" },
    initialWidth: Math.round((target.width || 1200) * 0.4),
  });
}

export function resetLayout(): void {
  if (dock) defaultLayout(dock);
}

export function showPanel(id: FixedPanel): void {
  const open = dock?.getPanel(id);
  if (open) open.api.setActive();
  else dock?.addPanel({ id, component: id, title: FIXED_PANELS[id], ...besideChat() });
}

export const PANEL_ACTIONS = {
  next: "Move to the next group",
  right: "Split to the right",
  below: "Split below",
  maximize: "Maximize or restore",
  close: "Close",
} as const;
export type PanelAction = keyof typeof PANEL_ACTIONS;

/** Everything that dragging can do with the current panel, for those who do not drag. */
export function actOnPanel(action: PanelAction): void {
  const panel = dock?.activePanel;
  if (!dock || !panel) return;
  const { group } = panel;
  switch (action) {
    case "next": {
      const { groups } = dock;
      const target = groups[(groups.indexOf(group) + 1) % groups.length];
      if (target && target !== group) panel.api.moveTo({ group: target });
      break;
    }
    case "right":
    case "below":
      panel.api.moveTo({ group, position: action === "right" ? "right" : "bottom" });
      break;
    case "maximize":
      if (panel.api.isMaximized()) panel.api.exitMaximized();
      else panel.api.maximize();
      break;
    case "close":
      panel.api.close();
  }
}

export function openThread(runId: string, threadId: string): void {
  open("thread", runId, threadId, threadId);
}

export function openDiff(runId: string, threadId: string): void {
  const name = threadId === "integration" ? "merged work" : threadId;
  open("diff", runId, threadId, `Diff: ${name}`);
}

/** Along the bottom, because a timeline needs the width. */
export function openTrace(runId: string): void {
  const id = `trace:${runId}`;
  const existing = dock?.getPanel(id);
  if (existing) {
    existing.api.setActive();
    return;
  }
  const other = dock?.panels.find((panel) => panel.id.startsWith("trace:"));
  dock?.addPanel({
    ...{ id, component: "trace", title: "Trace", params: { runId } },
    position: other ? { referencePanel: other.id, direction: "within" } : { direction: "below" },
  });
}

function open(component: "thread" | "diff", runId: string, threadId: string, title: string): void {
  const id = `${component}:${runId}:${threadId}`;
  const existing = dock?.getPanel(id);
  if (existing) existing.api.setActive();
  else dock?.addPanel({ id, component, title, params: { runId, threadId }, ...besideChat() });
}

/** New panels join the other ones, and never cover the chat or the usage. */
function besideChat() {
  const place = (referencePanel: string, direction: "within" | "above" | "right") => ({
    position: { referencePanel, direction },
  });
  const other = dock?.panels.findLast(
    ({ id }) => id !== "chat" && id !== "meter" && !id.startsWith("trace:"),
  );
  if (other) return place(other.id, "within");
  if (dock?.getPanel("meter")) return place("meter", "above");
  return dock?.getPanel("chat") ? place("chat", "right") : {};
}

export function Dock() {
  const [saved, setSaved] = useState<{ schemaVersion?: number; dock?: unknown } | null>();
  useEffect(() => {
    api.layout().then(setSaved, () => setSaved(null));
  }, []);

  const onReady = useCallback(
    ({ api: ready }: { api: DockviewApi }) => {
      dock = ready;
      try {
        if (saved?.schemaVersion !== SCHEMA_VERSION) throw new Error("No layout to restore");
        ready.fromJSON(saved.dock as Parameters<DockviewApi["fromJSON"]>[0]);
      } catch {
        defaultLayout(ready);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      ready.onDidLayoutChange(() => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          // Losing the arrangement of panels is not worth an error message.
          api.saveLayout({ schemaVersion: SCHEMA_VERSION, dock: ready.toJSON() }).catch(() => {});
        }, SAVE_DELAY_MS);
      });
    },
    [saved],
  );

  if (saved === undefined) return null;
  return (
    <DockviewReact
      className="dock"
      theme={themeLight}
      components={components}
      onReady={onReady}
      watermarkComponent={EmptyDock}
    />
  );
}

function EmptyDock() {
  return (
    <div className="empty">
      <p>Every panel is closed.</p>
      <button type="button" onClick={resetLayout}>
        Restore the panels
      </button>
    </div>
  );
}
