import type { AgentEvent, Usage } from "../../src/agents/types.js";
import type { Measured } from "../../src/audit/audit.js";
import type { BudgetState } from "../../src/budget/budget.js";
import type { PlanDecision } from "../../src/coordinator/coordinate.js";
import type { Plan } from "../../src/coordinator/plan.js";
import type { Cell, CellResult, EvalSetup, Judgement } from "../../src/eval/numbers.js";
import type { MemoryEvent } from "../../src/memory/server.js";
import type { MergeReport, PipelineEvent, Verdict } from "../../src/pipeline/pipeline.js";
import type { HubEntry } from "../../src/web/hub.js";

export type { BudgetState, HubEntry, Measured, MergeReport, Plan, PlanDecision, Verdict };

export type RunStatus =
  | "starting"
  | "planning"
  | "measuring"
  | "comparing"
  | "awaiting_plan"
  | "working"
  | "merging"
  | "summing_up"
  | "done"
  | "cancelled"
  | "failed"
  | "interrupted";

export type ThreadStatus =
  | "working"
  | "finished"
  | "failed"
  | "reviewing"
  | "fixing"
  | "adapting"
  | "merged"
  | "rejected"
  | "unchanged"
  | "stopped";

/** What the coordinator chat shows for a run, in order. */
export type ChatItem =
  | { seq: number; kind: "message"; text: string }
  | { seq: number; kind: "tools"; count: number }
  | { seq: number; kind: "plan"; number: number }
  | { seq: number; kind: "measured"; when: Measured["when"] }
  | { seq: number; kind: "evals" }
  | { seq: number; kind: "switched"; from: string; to: string; reason: string }
  | { seq: number; kind: "threads" }
  | { seq: number; kind: "result" };

/** How far a comparison of line-ups is. */
export interface EvalProgress {
  setup?: EvalSetup;
  checked: { task: string; problem?: string }[];
  running: Cell[];
  cells: CellResult[];
  judged: Judgement[];
}

export type ThreadEvent = AgentEvent | MemoryEvent | PipelineEvent;

export interface ThreadItem {
  seq: number;
  at: string;
  /** Set for work after the first run: "review", "fix" or "adapt". */
  step?: string;
  event: ThreadEvent;
}

export interface Thread {
  id: string;
  title: string;
  agent: string;
  branch: string;
  status: ThreadStatus;
  items: ThreadItem[];
  files: string[];
  outsideOwnership: string[];
  /** Whether the last check passed, if one ran. */
  checkOk?: boolean;
  verdict?: Pick<Verdict, "status" | "reason">;
}

/** What one agent or model used in a run. Vendors count differently, so never add these up. */
export interface UsageRow {
  name: string;
  calls: number;
  /** Calls that did not say what they used. */
  unreported: number;
  usage: Usage;
  costUsd: number | null;
}

export interface Run {
  id: string;
  /** Null for a run started with `dichestra run`. */
  goal: string | null;
  /** For an audit, what was measured before and after the work. */
  audit?: Partial<Record<Measured["when"], Measured>>;
  evals?: EvalProgress;
  /** The model that plans. */
  model?: string;
  startedAt: string;
  endedAt?: string;
  status: RunStatus;
  error?: string;
  items: ChatItem[];
  plans: Record<number, { plan: Plan; decision?: PlanDecision }>;
  threadIds: string[];
  threads: Record<string, Thread>;
  usage: Record<string, UsageRow>;
  budget?: BudgetState;
  merge?: MergeReport;
  acceptedInto?: string;
}

export interface Runs {
  order: string[];
  byId: Record<string, Run>;
}

export const NO_RUNS: Runs = { order: [], byId: {} };

export const newestRun = ({ order, byId }: Runs): Run | undefined => byId[order.at(-1) ?? ""];

const ENDED: RunStatus[] = ["done", "cancelled", "failed", "interrupted"];
export const hasEnded = (run: Run) => ENDED.includes(run.status);

const UNFINISHED: ThreadStatus[] = ["working", "reviewing", "fixing", "adapting"];

/**
 * Works out what to show from the log. Returns new objects for what changed and the same
 * ones for the rest, so a panel redraws only when its own thread has news. Each object is
 * copied once per batch, however many entries the batch has.
 */
export function applyEntries(state: Runs, entries: HubEntry[]): Runs {
  const next: Runs = { order: state.order, byId: { ...state.byId } };
  const copied = new Set<object>();

  const editRun = (id: string, at: string): Run => {
    const existing = next.byId[id];
    if (existing && copied.has(existing)) return existing;
    const run: Run = existing
      ? { ...existing, items: [...existing.items], usage: { ...existing.usage } }
      : {
          ...{ id, goal: null, startedAt: at, status: "starting" },
          ...{ items: [], plans: {}, threadIds: [], threads: {}, usage: {} },
        };
    if (!existing) next.order = [...next.order, id];
    copied.add(run);
    next.byId[id] = run;
    return run;
  };
  const editThread = (run: Run, id: string): Thread | undefined => {
    const existing = run.threads[id];
    if (!existing || copied.has(existing)) return existing;
    const thread = { ...existing, items: [...existing.items] };
    copied.add(thread);
    run.threads = { ...run.threads, [id]: thread };
    return thread;
  };

  for (const entry of entries) {
    const run = editRun(entry.runId, entry.at);
    const [threadId = "", step] = (entry.thread ?? "").split(".");
    if (entry.thread === null || threadId === "coordinator") applyToRun(run, entry, editThread);
    else if (entry.type === "thread_started") startThread(run, threadId, entry, copied);
    else applyToThread(run, editThread(run, threadId), step, entry);
  }
  return next;
}

function applyToRun(
  run: Run,
  { seq, at, type, data }: HubEntry,
  editThread: (run: Run, id: string) => Thread | undefined,
): void {
  switch (type) {
    case "goal": {
      const { goal, model, audit, ...rest } = data as Goal;
      run.goal = goal;
      if (model) run.model = model;
      if (audit) run.audit = {};
      run.status = audit ? "measuring" : "planning";
      if (rest.eval) {
        run.evals = { checked: [], running: [], cells: [], judged: [] };
        run.status = "comparing";
        run.items.push({ seq, kind: "evals" });
      }
      break;
    }
    case "measured": {
      const measured = data as Measured;
      run.audit = { ...run.audit, [measured.when]: measured };
      run.items.push({ seq, kind: "measured", when: measured.when });
      break;
    }
    case "eval_started":
    case "task_checked":
    case "cell_started":
    case "cell_finished":
    case "judged":
      if (run.evals) run.evals = nextProgress(run.evals, type, data);
      break;
    case "budget":
      run.budget = data as BudgetState;
      break;
    case "switched": {
      const { from, to, reason } = data as Switched;
      run.items.push({ seq, kind: "switched", from, to, reason });
      run.model = `${from}, then ${to}`;
      break;
    }
    case "message":
      run.items.push({ seq, kind: "message", text: (data as { text: string }).text });
      break;
    case "tool": {
      // The coordinator reads many files. One line that counts up is enough.
      const last = run.items.at(-1);
      if (last?.kind === "tools") {
        run.items[run.items.length - 1] = { ...last, count: last.count + 1 };
      } else run.items.push({ seq, kind: "tools", count: 1 });
      break;
    }
    case "model_call":
      addUsage(run, "Coordinator", (data as { usage: Usage }).usage, null);
      break;
    case "plan_submitted": {
      const { number, plan } = data as { number: number; plan: Plan };
      run.plans = { ...run.plans, [number]: { plan } };
      run.items.push({ seq, kind: "plan", number });
      run.status = "awaiting_plan";
      break;
    }
    case "plan_decided": {
      const { number, decision } = data as { number: number; decision: PlanDecision };
      const submitted = run.plans[number];
      if (submitted) run.plans = { ...run.plans, [number]: { ...submitted, decision } };
      run.status = decision.type === "approve" ? "working" : "planning";
      break;
    }
    case "run_started":
      run.status = "working";
      run.items.push({ seq, kind: "threads" });
      break;
    case "run_finished":
      run.status = run.goal === null ? "done" : "merging";
      if (run.goal === null) run.endedAt = at;
      break;
    case "merge_finished":
      run.merge = data as MergeReport;
      run.items.push({ seq, kind: "result" });
      if (run.goal !== null) run.status = "summing_up";
      break;
    case "accepted":
      run.acceptedInto = (data as { branch: string }).branch || "your checkout";
      break;
    case "finished": {
      const { status, error } = data as { status: RunStatus; error?: string };
      run.status = status;
      if (at) run.endedAt = at;
      if (error) run.error = error;
      if (run.evals) run.evals = { ...run.evals, running: [] };
      for (const id of run.threadIds) {
        if (!UNFINISHED.includes(run.threads[id]?.status as ThreadStatus)) continue;
        const thread = editThread(run, id);
        if (thread) thread.status = "stopped";
      }
      break;
    }
  }
}

interface Goal {
  goal: string;
  model?: string;
  audit?: true;
  eval?: true;
}

function nextProgress(evals: EvalProgress, type: string, data: unknown): EvalProgress {
  const { checked, running, cells, judged } = evals;
  const cell = data as CellResult;
  switch (type) {
    case "eval_started":
      return { ...evals, setup: data as EvalSetup };
    case "task_checked":
      return { ...evals, checked: [...checked, data as EvalProgress["checked"][number]] };
    case "cell_started":
      return { ...evals, running: [...running, cell] };
    case "cell_finished": {
      const others = running.filter(
        ({ task, lineup, attempt }) =>
          task !== cell.task || lineup !== cell.lineup || attempt !== cell.attempt,
      );
      return { ...evals, running: others, cells: [...cells, cell] };
    }
    default:
      return { ...evals, judged: [...judged, data as Judgement] };
  }
}

type Switched = Extract<AgentEvent, { type: "switched" }>;

function startThread(run: Run, id: string, entry: HubEntry, copied: Set<object>): void {
  const data = entry.data as {
    agent: string;
    label?: string;
    title?: string;
    prompt: string;
    worktree: { branch: string };
  };
  const thread: Thread = {
    id,
    title: data.title ?? data.prompt.split("\n")[0] ?? id,
    agent: data.label ?? data.agent,
    branch: data.worktree.branch,
    status: "working",
    ...{ items: [], files: [], outsideOwnership: [] },
  };
  copied.add(thread);
  run.threads = { ...run.threads, [id]: thread };
  run.threadIds = [...run.threadIds, id];
}

const STEP_STATUS: Record<string, ThreadStatus> = {
  review: "reviewing",
  fix: "fixing",
  adapt: "adapting",
};

function applyToThread(
  run: Run,
  thread: Thread | undefined,
  step: string | undefined,
  { seq, at, type, data }: HubEntry,
): void {
  if (!thread) return; // the check on the base commit belongs to no thread
  if (type === "thread_finished") {
    const report = data as {
      status: string;
      text: string;
      files: string[];
      outsideOwnership?: string[];
      usage: Usage | null;
      costUsd: number | null;
    };
    thread.status = report.status === "completed" ? "finished" : "failed";
    thread.files = report.files;
    thread.outsideOwnership = report.outsideOwnership ?? [];
    if (thread.status === "failed") {
      thread.items.push({ seq, at, event: { type: "warning", message: report.text } });
    }
    addUsage(run, thread.agent, report.usage, report.costUsd);
    return;
  }

  const event = data as ThreadEvent;
  const status = step && STEP_STATUS[step];
  if (status) thread.status = status;
  switch (event.type) {
    case "check":
      thread.checkOk = event.ok;
      break;
    case "switched":
      // The first agent's usage is told here, because only the last one ends the step.
      if (event.used) addUsage(run, event.from, event.used.usage, event.used.costUsd);
      if (!step) thread.agent = event.to;
      break;
    case "work_finished":
      addUsage(run, event.agent, event.usage, event.costUsd);
      return;
    case "verdict":
      thread.verdict = { status: event.status, reason: event.reason };
      thread.status = event.status;
      break;
    case "work_started":
    case "tool_result":
    case "plan_limits":
    case "session":
    case "result":
      return; // nothing in these that the panel does not show elsewhere
  }
  thread.items.push({ seq, at, event, ...(step ? { step } : {}) });
}

function addUsage(run: Run, name: string, usage: Usage | null, costUsd: number | null): void {
  const row = run.usage[name] ?? {
    ...{ name, calls: 0, unreported: 0, costUsd: null },
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
  };
  run.usage[name] = {
    name,
    calls: row.calls + 1,
    unreported: row.unreported + (usage ? 0 : 1),
    usage: {
      inputTokens: row.usage.inputTokens + (usage?.inputTokens ?? 0),
      cachedInputTokens: row.usage.cachedInputTokens + (usage?.cachedInputTokens ?? 0),
      outputTokens: row.usage.outputTokens + (usage?.outputTokens ?? 0),
    },
    costUsd: costUsd === null ? row.costUsd : (row.costUsd ?? 0) + costUsd,
  };
}

/** What waits for the user, most urgent first. Only the newest run can still need them. */
export function waitingForUser(runs: Runs): { run: Run; kind: "plan" | "result" }[] {
  const run = newestRun(runs);
  if (!run) return [];
  if (run.status === "awaiting_plan") return [{ run, kind: "plan" }];
  if (hasEnded(run) && run.merge?.result && !run.acceptedInto) return [{ run, kind: "result" }];
  return [];
}
