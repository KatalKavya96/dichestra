import { useMemo, useRef } from "react";
import { boardOf, COLUMNS, type Column } from "../board.js";
import { openThread } from "../dock.js";
import { newestRun } from "../model.js";
import { useGlide } from "../parts/motion.js";
import { Status } from "../parts/status.js";
import { useStore } from "../store.js";

export function BoardPanel() {
  const runId = useStore((state) => newestRun(state.runs)?.id);
  // The run is a new object many times a second while agents work. The text is the same
  // until a card moves, so only then is the board drawn again.
  const text = useStore((state) => {
    const run = newestRun(state.runs);
    return run ? JSON.stringify(boardOf(run)) : "";
  });
  const board = useMemo(
    () => (text ? (JSON.parse(text) as ReturnType<typeof boardOf>) : null),
    [text],
  );
  const agents = useStore((state) => state.team?.agents);
  const ref = useRef<HTMLDivElement>(null);
  useGlide(ref, text);
  if (!runId || !board || Object.values(board).every((cards) => cards.length === 0)) {
    return <p className="empty">The tasks of the newest goal show up here, sorted by progress.</p>;
  }
  return (
    <div className="board" ref={ref}>
      {(Object.keys(COLUMNS) as Column[]).map((column) => (
        <section key={column} aria-label={COLUMNS[column]}>
          <h2>
            {COLUMNS[column]} <span className="agent">{board[column].length}</span>
          </h2>
          <ul className="plain">
            {board[column].map(({ id, title, agent, status }) => (
              <li key={id} data-key={`${runId} ${id}`} className="card board-card">
                {status ? (
                  <button type="button" className="link" onClick={() => openThread(runId, id)}>
                    {title}
                  </button>
                ) : (
                  <span>{title}</span>
                )}
                <span className="agent">
                  {agents?.find((known) => known.id === agent)?.label ?? agent}
                </span>
                {status && <Status value={status} />}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
