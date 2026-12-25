import {
  type DockviewApi,
  DockviewReact,
  type IDockviewPanelHeaderProps,
  type SerializedDockview,
  themeLight,
} from "dockview-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import {
  arrange,
  diffPanel,
  type FixedPanel,
  fixed,
  LAYOUTS,
  type Layout,
  type Panel,
  threadPanel,
  tracePanel,
} from "./layouts.js";
import { AccountsPanel } from "./panels/accounts.js";
import { ApprovalsPanel } from "./panels/approvals.js";
import { AuditPanel } from "./panels/audit.js";
import { BoardPanel } from "./panels/board.js";
import { ChatPanel } from "./panels/chat.js";
import { DiffPanel } from "./panels/diff.js";
import { EvalsPanel } from "./panels/evals.js";
import { MeterPanel } from "./panels/meter.js";
import { ModelsPanel } from "./panels/models.js";
import { ThreadPanel } from "./panels/thread.js";
import { TracePanel } from "./panels/trace.js";
import { restoreScroll } from "./parts/scroll.js";
import { useStore } from "./store.js";

const SCHEMA_VERSION = 1;
const SAVE_DELAY_MS = 500;

const components = {
  chat: ChatPanel,
  board: BoardPanel,
  audit: AuditPanel,
  evals: EvalsPanel,
  approvals: ApprovalsPanel,
  meter: MeterPanel,
  thread: ThreadPanel,
  diff: DiffPanel,
  trace: TracePanel,
  accounts: AccountsPanel,
  models: ModelsPanel,
};

let dock: DockviewApi | undefined;
/** The panels after the last change, so that closing one can be undone. */
let last: SerializedDockview | undefined;
let rearranging = false;

/** Changes many panels at once, which should not look like the user closed them. */
function rearrange(change: (target: DockviewApi) => void): void {
  if (!dock) return;
  rearranging = true;
  try {
    change(dock);
  } finally {
    last = dock.toJSON();
    rearranging = false;
  }
}

function offerUndo(text: string, before: SerializedDockview): void {
  const restore = () => {
    rearrange((target) => target.fromJSON(before, { reuseExistingPanels: true }));
    useStore.setState({ undo: undefined });
    focusPanel();
  };
  useStore.setState({ undo: { text, restore } });
}

export function changeLayout(layout: Layout): void {
  const before = dock?.toJSON();
  rearrange((target) => arrange(target, layout, useStore.getState().runs));
  if (before) offerUndo(`Changed to “${LAYOUTS[layout]}”`, before);
}

function onChange(): void {
  restoreScroll();
  if (!dock || rearranging) return;
  const before = last;
  last = dock.toJSON();
  const open = last.panels;
  const closed = Object.values(before?.panels ?? {}).filter(({ id }) => !(id in open));
  if (!before || closed.length === 0) return;
  offerUndo(`Closed “${closed.map(({ title }) => title).join(", ")}”`, before);
  // The button or tab that had the focus is gone, and the next key press would go nowhere.
  if (document.activeElement === document.body) focusPanel();
}

export function focusPanel(group = dock?.activeGroup): void {
  group?.element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
}

/** F6 goes from panel to panel, as it does in Windows and many editors. */
function focusNextPanel(step: 1 | -1): void {
  const groups = dock?.groups ?? [];
  const current = groups.findIndex(({ element }) => element.contains(document.activeElement));
  const start = current < 0 && step < 0 ? 0 : current;
  const next = groups[(start + step + groups.length) % groups.length];
  next?.activePanel?.api.setActive();
  focusPanel(next);
}

export function onDockKey(event: KeyboardEvent): void {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const onTab = event.target instanceof Element && event.target.matches('.dock [role="tab"]');
  if (event.key === "F6") focusNextPanel(event.shiftKey ? -1 : 1);
  else if (event.key === "Delete" && onTab) actOnPanel("close");
  else return;
  event.preventDefault();
}

export const currentPanel = () => dock?.activePanel?.title;

export function showPanel(id: FixedPanel): void {
  const open = dock?.getPanel(id);
  if (open) open.api.setActive();
  else dock?.addPanel({ ...fixed(id), ...besideChat() });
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

export const openThread = (runId: string, threadId: string) => open(threadPanel(runId, threadId));
export const openDiff = (runId: string, threadId: string) => open(diffPanel(runId, threadId));

/** Along the bottom, because a timeline needs the width. */
export function openTrace(runId: string): void {
  const other = dock?.panels.find((panel) => panel.id.startsWith("trace:"));
  open(tracePanel(runId), {
    position: other ? { referencePanel: other.id, direction: "within" } : { direction: "below" },
  });
}

function open(panel: Panel, place: object = besideChat()): void {
  const existing = dock?.getPanel(panel.id);
  if (existing) existing.api.setActive();
  else dock?.addPanel({ ...panel, ...place });
}

/** New panels join the other ones, and never cover the chat or the usage. */
function besideChat() {
  const place = (referencePanel: string, direction: "within" | "above" | "right") => ({
    position: { referencePanel, direction },
  });
  const other = dock?.panels.findLast(
    ({ id }) => id !== "chat" && id !== "meter" && id !== "board" && !id.startsWith("trace:"),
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
        arrange(ready, "chat", useStore.getState().runs);
      }
      last = ready.toJSON();
      let timer: ReturnType<typeof setTimeout> | undefined;
      ready.onDidLayoutChange(() => {
        onChange();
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
      defaultTabComponent={Tab}
      onReady={onReady}
      watermarkComponent={EmptyDock}
    />
  );
}

/**
 * Dockview's own tab has a button inside the tab, which screen readers cannot offer. Here the
 * cross is only for the mouse. The keyboard has the Delete key and the "Panels" menu.
 */
function Tab({ api }: IDockviewPanelHeaderProps) {
  const [title, setTitle] = useState(api.title);
  useEffect(() => {
    const listener = api.onDidTitleChange((event) => setTitle(event.title));
    return () => listener.dispose();
  }, [api]);
  return (
    <div className="tab">
      {title}
      <span
        className="tab-close"
        aria-hidden="true"
        onPointerDown={(event) => event.stopPropagation()} // a press here is not a drag
        onClick={() => api.close()}
      >
        ✕
      </span>
    </div>
  );
}

function EmptyDock() {
  return (
    <div className="empty">
      <p>Every panel is closed.</p>
      <button type="button" onClick={() => changeLayout("chat")}>
        Restore the panels
      </button>
    </div>
  );
}
