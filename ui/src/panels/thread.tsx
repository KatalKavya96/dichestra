import { useVirtualizer } from "@tanstack/react-virtual";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useRef } from "react";
import { openDiff } from "../dock.js";
import type { ThreadItem } from "../model.js";
import { describe } from "../parts/describe.js";
import { count } from "../parts/result-card.js";
import { useFollow } from "../parts/scroll.js";
import { Status } from "../parts/status.js";
import { useStore } from "../store.js";

const STEPS: Record<string, string> = { review: "Reviewer", fix: "Fix", adapt: "Fitting in" };

export interface ThreadParams {
  runId: string;
  threadId: string;
}

export function ThreadPanel({ params }: IDockviewPanelProps<ThreadParams>) {
  const { runId, threadId } = params;
  const thread = useStore((state) => state.runs.byId[runId]?.threads[threadId]);
  const replaying = useStore((state) => state.replay !== undefined);
  if (!thread) {
    return (
      <p className="empty">
        {replaying
          ? "Not part of the replay at this point."
          : "This run is no longer in the history."}
      </p>
    );
  }
  return (
    <div className="thread">
      <header className="panel-head">
        <h2>{thread.title}</h2>
        <div className="thread-foot">
          <Status value={thread.status} />
          <span className="agent">{thread.agent}</span>
          {thread.files.length > 0 && (
            <button type="button" className="link small" onClick={() => openDiff(runId, threadId)}>
              {count(thread.files.length, "file")} changed
            </button>
          )}
        </div>
        {thread.verdict?.reason && <p className="problem">{thread.verdict.reason}</p>}
      </header>
      <EventList items={thread.items} />
    </div>
  );
}

/** Draws only the lines in view, so a thread with thousands of events stays fast. */
function EventList({ items }: { items: ThreadItem[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const { follow, onScroll } = useFollow(scroller);
  const list = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 34,
    // The log only grows, so the position of a line is a good key. A function made from
    // `items` would be a new one each time, and make it measure the whole list again.
    overscan: 12,
    // Otherwise each list is drawn on its own after a scroll, and the next one's look at its
    // height then makes the browser lay out the page again: six times per frame.
    useFlushSync: false,
  });
  const size = list.getTotalSize();

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new size is the reason to scroll
  useEffect(follow, [size]);

  return (
    <div
      className="events"
      ref={scroller}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: lets the keyboard scroll it
      tabIndex={0}
      role="log"
      aria-live="off"
      aria-label="Events"
      onScroll={onScroll}
    >
      <div style={{ height: size, position: "relative" }}>
        {list.getVirtualItems().map(({ index, key, start }) => {
          const item = items[index];
          if (!item) return null;
          const { label, text, tone = "" } = describe(item.event);
          return (
            <div
              key={key}
              data-index={index}
              ref={list.measureElement}
              className={`event ${tone}`}
              style={{ transform: `translateY(${start}px)` }}
            >
              {item.step && <span className="step">{STEPS[item.step] ?? item.step}</span>}
              {label && <span className="event-label">{label}</span>}
              <span className="event-text">{text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
