import { useVirtualizer } from "@tanstack/react-virtual";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LogEntry } from "../../../src/event-log.js";
import { api } from "../api.js";
import { replayAt, useStore } from "../store.js";
import {
  buildTrace,
  duration,
  type Span,
  shortensWait,
  timeAxis,
  timeWaited,
  visibleRows,
} from "../trace.js";

const ROW_HEIGHT = 28;
/** Enough to read. The log file has the rest. */
const MAX_TEXT = 50_000;

export function TracePanel({ params: { runId } }: IDockviewPanelProps<{ runId: string }>) {
  const log = useStore((state) => state.logs[runId]);
  const goal = useStore((state) => state.live.byId[runId]?.goal);
  const replay = useStore(({ replay }) => (replay?.runId === runId ? replay : undefined));
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set());
  const [selected, setSelected] = useState<number>();
  const trace = useMemo(() => buildTrace(log?.entries ?? []), [log]);
  const place = useMemo(() => timeAxis(trace), [trace]);
  const rows = visibleRows(trace.spans, collapsed);
  const span = rows.find((row) => row.span.seq === selected)?.span;

  const scroller = useRef<HTMLDivElement>(null);
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  if (!log) return <p className="empty">This run is no longer in the history.</p>;
  const waited = timeWaited(trace);
  const playhead = replay && place(Date.parse(log.entries[replay.position - 1]?.at ?? "") || 0);
  const toggle = (seq: number) => {
    const next = new Set(collapsed);
    if (!next.delete(seq)) next.add(seq);
    setCollapsed(next);
  };

  return (
    <div className="trace">
      <header className="panel-head">
        <h2>{goal ?? "A run started from the terminal"}</h2>
        <div className="thread-foot">
          <span className="quiet">
            {trace.running ? "Running for" : "Took"} {duration(trace.end - trace.start)}
            {waited > 0 &&
              `, of which ${duration(waited)} waiting for you${shortensWait(trace) ? " (drawn shorter)" : ""}`}
          </span>
          <button
            type="button"
            className="link small"
            onClick={() => replayAt(runId, 1, { playing: true })}
          >
            Replay from the start
          </button>
        </div>
      </header>
      <div className="trace-body">
        <div className="trace-rows" ref={scroller}>
          <ul className="plain" style={{ height: list.getTotalSize() }} aria-label="Steps">
            {list.getVirtualItems().map(({ index, start }) => {
              const row = rows[index];
              if (!row) return null;
              return (
                <li key={row.span.seq} style={{ transform: `translateY(${start}px)` }}>
                  <TraceRow
                    {...row}
                    {...{ place, playhead }}
                    end={trace.end}
                    selected={row.span.seq === selected}
                    open={!collapsed.has(row.span.seq)}
                    onSelect={() => setSelected(row.span.seq)}
                    onToggle={() => toggle(row.span.seq)}
                  />
                </li>
              );
            })}
          </ul>
        </div>
        {span && <Detail key={span.seq} runId={runId} span={span} />}
      </div>
    </div>
  );
}

interface TraceRowProps {
  span: Span;
  depth: number;
  place: (time: number) => number;
  playhead: number | undefined;
  end: number;
  selected: boolean;
  open: boolean;
  onSelect: () => void;
  onToggle: () => void;
}

function TraceRow(props: TraceRowProps) {
  const { span, depth, place, playhead, end, selected, open, onSelect, onToggle } = props;
  const { kind, name, detail, failed } = span;
  const from = place(span.start);
  const indent = 8 + depth * 16;
  const time = duration((span.end ?? end) - span.start);
  const classes = ["trace-row", `is-${kind}`, failed && "failed", selected && "selected"];
  return (
    <div className={classes.filter(Boolean).join(" ")}>
      {span.children.length > 0 && (
        <button
          type="button"
          className="trace-toggle"
          style={{ left: indent }}
          aria-expanded={open}
          aria-label={`Steps of ${name}`}
          onClick={onToggle}
        >
          {open ? "▾" : "▸"}
        </button>
      )}
      <button type="button" className="trace-main" aria-pressed={selected} onClick={onSelect}>
        {/* Only the name is indented, so that all bars share one time axis. */}
        <span
          className="trace-name"
          style={{ paddingLeft: indent + 24 }}
          title={`${name} ${detail}`}
        >
          <b>{name}</b> {detail && <span>{detail}</span>}
        </span>
        <span className="trace-track" aria-hidden="true">
          <span
            className="trace-bar"
            style={{
              left: `${from * 100}%`,
              width: `${(place(span.end ?? end) - from) * 100}%`,
            }}
          />
          {playhead !== undefined && (
            <span className="trace-playhead" style={{ left: `${playhead * 100}%` }} />
          )}
        </span>
        <span className="trace-time">
          {failed && "Failed, "}
          {span.end === null ? "running" : time}
        </span>
      </button>
    </div>
  );
}

/** Everything the log has about one step, loaded when it is opened. */
function Detail({ runId, span }: { runId: string; span: Span }) {
  const [entries, setEntries] = useState<LogEntry[]>();
  const [problem, setProblem] = useState("");
  const { usage } = span;
  const seqs = span.entries.join();

  useEffect(() => {
    let current = true;
    Promise.all(seqs.split(",").map((seq) => api.entry(runId, Number(seq)))).then(
      (loaded) => current && setEntries(loaded),
      (error: Error) => current && setProblem(error.message),
    );
    return () => {
      current = false;
    };
  }, [runId, seqs]);

  return (
    <aside className="trace-detail" aria-label="Details">
      <h2>{span.name}</h2>
      {usage && (
        <p className="quiet">
          {usage.inputTokens.toLocaleString()} tokens in, {usage.cachedInputTokens.toLocaleString()}{" "}
          of them from cache, {usage.outputTokens.toLocaleString()} out
        </p>
      )}
      <div>
        <button
          type="button"
          onClick={() => replayAt(runId, positionOf(runId, span.seq), { playing: false })}
        >
          Show everything as it was then
        </button>
      </div>
      {problem && <p className="problem">{problem}</p>}
      {entries?.map((entry) => (
        <EntryView key={entry.seq} entry={entry} />
      ))}
    </aside>
  );
}

function positionOf(runId: string, seq: number): number {
  const entries = useStore.getState().logs[runId]?.entries ?? [];
  return entries.findIndex((entry) => entry.seq === seq) + 1;
}

/** What the row already says. */
const HIDDEN = ["type", "id", "name", "number", "ok", "usage", "durationMs"];
const FIELD_NAMES: Record<string, string> = {
  detail: "Input",
  system: "Standing instructions",
  text: "Final answer",
  stop: "Stopped because",
};

function EntryView({ entry: { data, raw } }: { entry: LogEntry }) {
  const fields = Object.entries(data as object).filter(
    ([key, value]) => !HIDDEN.includes(key) && value !== "" && value !== null,
  );
  return (
    <>
      {fields.map(([key, value]) => (
        <div key={key}>
          <h3>{FIELD_NAMES[key] ?? title(key)}</h3>
          <Output text={shorten(value)} />
        </div>
      ))}
      {raw !== undefined && (
        <details>
          <summary className="quiet">As the vendor sent it</summary>
          <Output text={shorten(raw)} />
        </details>
      )}
    </>
  );
}

const title = (key: string) =>
  key.charAt(0).toUpperCase() +
  key.slice(1).replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);

function shorten(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[The log has the rest]` : text;
}

/** Can be scrolled, so the keyboard has to be able to reach it. */
function Output({ text }: { text: string }) {
  // biome-ignore lint/a11y/noNoninteractiveTabindex: see above
  return <pre tabIndex={0}>{text}</pre>;
}
