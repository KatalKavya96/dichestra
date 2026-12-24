import { replayAt, stopReplay, useStore } from "../store.js";
import { duration } from "../trace.js";

const SPEEDS = [1, 5, 20];

export function ReplayBar() {
  const replay = useStore((state) => state.replay);
  const log = useStore((state) => state.logs[state.replay?.runId ?? ""]);
  if (!replay || !log) return null;
  const { runId, position, playing, speed } = replay;
  const { entries } = log;
  const time = (index: number) => Date.parse(entries[index]?.at ?? "");
  const passed = duration(time(position - 1) - time(0) || 0);
  const atEnd = position >= entries.length;
  return (
    <section className="replay" aria-label="Replay">
      <strong>Replay</strong>
      <button
        type="button"
        onClick={() => replayAt(runId, atEnd ? 1 : position, { playing: !playing || atEnd })}
      >
        {playing ? "Pause" : "Play"}
      </button>
      <input
        type="range"
        aria-label="Position in the run"
        aria-valuetext={`${passed} after the start`}
        min={1}
        max={entries.length}
        value={position}
        onChange={(event) => replayAt(runId, Number(event.target.value), { playing: false })}
      />
      <span className="elapsed">{passed}</span>
      <select
        aria-label="Speed"
        value={speed}
        onChange={(event) => replayAt(runId, position, { speed: Number(event.target.value) })}
      >
        {SPEEDS.map((value) => (
          <option key={value} value={value}>
            {value}× speed
          </option>
        ))}
      </select>
      <button type="button" onClick={stopReplay}>
        Back to the present
      </button>
      <span className="quiet">Shown from the log. No agent or model is running for this.</span>
    </section>
  );
}
