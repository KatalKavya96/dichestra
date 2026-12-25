import type { Usage } from "../../src/agents/types.js";
import type { HubEntry } from "./model.js";

/** Something in a run that took time. */
export interface Span {
  /** The log entry it begins with, which also identifies it. */
  seq: number;
  kind: "actor" | "step" | "model" | "tool" | "check" | "wait";
  name: string;
  detail: string;
  start: number;
  /** Null while it is still going on. */
  end: number | null;
  failed: boolean;
  usage: Usage | null;
  /** The log entries that hold its input and output. */
  entries: number[];
  children: Span[];
}

export interface Trace {
  spans: Span[];
  start: number;
  end: number;
  running: boolean;
}

const STEP_NAMES: Record<string, string> = {
  review: "Review",
  fix: "Fix",
  adapt: "Fit in with merged work",
};

interface Work {
  agent?: string;
  label?: string;
  title?: string;
  prompt?: string;
  kind?: string;
  id?: string;
  name?: string;
  detail?: string;
  ok?: boolean;
  status?: string;
  stop?: string;
  command?: string;
  durationMs?: number;
  usage?: Usage | null;
  used?: { usage: Usage | null };
}

/** Of two agents that worked on one thing, one after the other. */
function sum(first: Usage | null = null, second: Usage | null = null): Usage | null {
  if (!first || !second) return first ?? second;
  return {
    inputTokens: first.inputTokens + second.inputTokens,
    cachedInputTokens: first.cachedInputTokens + second.cachedInputTokens,
    outputTokens: first.outputTokens + second.outputTokens,
  };
}

/** Works out from the log what ran when, inside what. Entries must be of one run. */
export function buildTrace(entries: HubEntry[]): Trace {
  const spans: Span[] = [];
  /** What has not ended yet, by thread and then by tool call or kind of step. */
  const open = new Map<string, Span>();
  const actors = new Map<string, Span>();
  let ended = false;
  let end = 0;

  const add = (parent: Span | undefined, span: Partial<Span> & Pick<Span, "seq" | "kind">) => {
    const full: Span = {
      ...{ name: "", detail: "", start: end, end: null, failed: false, usage: null },
      ...{ entries: [span.seq], children: [], ...span },
    };
    (parent?.children ?? spans).push(full);
    return full;
  };
  const close = (key: string, entry?: HubEntry, extra: Partial<Span> = {}) => {
    const span = open.get(key);
    if (!span) return;
    open.delete(key);
    Object.assign(span, { end, ...extra });
    if (entry) span.entries.push(entry.seq);
  };
  /** For when something ends without telling, such as the tools of an agent that was killed. */
  const closeAll = (prefix: string) => {
    for (const key of [...open.keys()]) if (key.startsWith(prefix)) close(key);
  };

  for (const entry of entries) {
    const { seq, type, thread } = entry;
    // Taking the result can happen days later and is not part of the run.
    if (type === "accepted") continue;
    // The end that is made up for an interrupted run has no time.
    end = Date.parse(entry.at) || end;
    const data = entry.data as Work;

    if (thread === null) {
      if (type === "merge_finished" && !actors.has("coordinator")) ended = true;
      continue;
    }
    const [id = "", step] = thread.split(".");
    const actor = actors.get(id);
    const parent = open.get(`${id}/${step ?? "work"}`) ?? actor;

    switch (type) {
      case "goal": {
        const span = add(undefined, { seq, kind: "actor", name: "Coordinator" });
        actors.set(id, span);
        open.set(`${id}/`, span);
        break;
      }
      case "instructions":
        actor?.entries.push(seq);
        break;
      case "model_call":
        add(actor, {
          ...{ seq, kind: "model", name: "Model call", end, usage: data.usage ?? null },
          start: end - (data.durationMs ?? 0),
          failed: data.stop === "refused" || data.stop === "max_tokens",
        });
        break;
      case "measured":
        add(actor, {
          ...{ seq, kind: "check", name: "Measured the tests", end },
          start: end - (data.durationMs ?? 0),
        });
        break;
      case "plan_submitted":
        open.set(`${id}/plan`, add(actor, { seq, kind: "wait", name: "Waiting for you" }));
        break;
      case "plan_decided":
        close(`${id}/plan`, entry);
        break;
      case "thread_started": {
        const name = data.title ?? data.prompt?.split("\n")[0] ?? id;
        const detail = data.label ?? data.agent ?? "";
        const span = add(undefined, { seq, kind: "actor", name, detail });
        actors.set(id, span);
        open.set(`${id}/`, span);
        open.set(`${id}/work`, add(span, { seq, kind: "step", name: "Work", detail }));
        break;
      }
      case "thread_finished":
        closeAll(`${id}/work/`);
        close(`${id}/work`, entry, {
          failed: data.status !== "completed",
          usage: sum(open.get(`${id}/work`)?.usage, data.usage),
        });
        break;
      case "work_started": {
        const kind = data.kind ?? "";
        const name = STEP_NAMES[kind] ?? kind;
        const span = add(actor, { seq, kind: "step", name, detail: data.agent ?? "" });
        open.set(`${id}/${kind}`, span);
        break;
      }
      case "work_finished":
        closeAll(`${id}/${data.kind}/`);
        close(`${id}/${data.kind}`, entry, {
          failed: data.status !== "completed",
          usage: sum(open.get(`${id}/${data.kind}`)?.usage, data.usage),
        });
        break;
      case "review":
        actor?.children.findLast(({ kind }) => kind === "step")?.entries.push(seq);
        break;
      case "switched":
        parent?.entries.push(seq);
        if (parent && data.used) parent.usage = data.used.usage;
        break;
      case "tool": {
        const span = add(parent, {
          ...{ seq, kind: "tool", name: data.name ?? "", detail: data.detail ?? "" },
        });
        // Logs from before phase 6 do not say when a tool ended.
        if (data.id) open.set(`${id}/${step ?? "work"}/${data.id}`, span);
        else span.end = end;
        break;
      }
      case "tool_result":
        close(`${id}/${step ?? "work"}/${data.id}`, entry, { failed: data.ok === false });
        break;
      case "check":
        add(actor, {
          ...{ seq, kind: "check", detail: data.command ?? "", end, failed: !data.ok },
          name: actor ? "Check" : "Check before any change",
          start: end - (data.durationMs ?? 0),
        });
        break;
      case "verdict":
        closeAll(`${id}/`);
        break;
      case "finished":
        ended = true;
        break;
    }
  }
  if (ended) closeAll("");
  // Keys differ in kind but the root spans must also cover what was measured backwards.
  const start = Math.min(end, ...spans.map((span) => span.start));
  return { spans, start, end, running: !ended };
}

export interface Row {
  span: Span;
  depth: number;
}

/** The spans as lines from top to bottom, without what is inside a collapsed one. */
export function visibleRows(spans: Span[], collapsed: ReadonlySet<Span["seq"]>, depth = 0): Row[] {
  return spans.flatMap((span) => [
    { span, depth },
    ...(collapsed.has(span.seq) ? [] : visibleRows(span.children, collapsed, depth + 1)),
  ]);
}

/** A wait takes up at most this share of the time in which something happened. */
const WAIT_SHARE = 0.08;

/**
 * Where a moment is on the time axis, from 0 to 1. The time you took to answer is cut
 * short, or one long lunch would squeeze everything else into a few pixels.
 */
export function timeAxis(trace: Trace): (time: number) => number {
  const { start, end } = trace;
  const waits = waitsOf(trace);
  const longest = longestWait(trace);
  const place = (time: number) =>
    waits.reduce((sum, { from, to }) => {
      const spent = Math.min(Math.max(time - from, 0), to - from);
      const scale = to - from > longest ? longest / (to - from) : 1;
      return sum - spent * (1 - scale);
    }, time - start);
  const whole = Math.max(place(end), 1);
  return (time) => Math.min(Math.max(place(time) / whole, 0), 1);
}

const waitsOf = ({ spans, end }: Trace) =>
  spans
    .flatMap(({ children }) => children)
    .filter(({ kind }) => kind === "wait")
    .map((span) => ({ from: span.start, to: span.end ?? end }));

const longestWait = (trace: Trace) =>
  Math.max((trace.end - trace.start - timeWaited(trace)) * WAIT_SHARE, 1);

export const shortensWait = (trace: Trace) =>
  waitsOf(trace).some(({ from, to }) => to - from > longestWait(trace));

export const timeWaited = (trace: Trace) =>
  waitsOf(trace).reduce((sum, { from, to }) => sum + to - from, 0);

export function duration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
