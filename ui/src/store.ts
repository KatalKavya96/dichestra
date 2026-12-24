import { create } from "zustand";
import { followEvents, type Project, type TeamView } from "./api.js";
import { applyEntries, type HubEntry, NO_RUNS, type Runs } from "./model.js";

export interface Replay {
  runId: string;
  /** How many of the run's entries are applied. */
  position: number;
  playing: boolean;
  speed: number;
}

interface State {
  /** What the panels show: the present, or a moment of an earlier run during a replay. */
  runs: Runs;
  /** The present, also during a replay. */
  live: Runs;
  /** Every entry of each run. The arrays grow in place, and a new wrapper says so. */
  logs: Record<string, { entries: HubEntry[] }>;
  replay: Replay | undefined;
  project: Project | undefined;
  team: TeamView | undefined;
  connection: "connecting" | "live" | "reconnecting" | "refused";
  /** The goal being typed. Here, so that it survives closing or rearranging the chat. */
  draft: string;
  /** Brings back the panels as they were before the last one was closed. */
  undo: { text: string; restore: () => void } | undefined;
  /** The last request that went wrong, shown until it is dismissed. */
  problem: string | undefined;
}

export const useStore = create<State>(() => ({
  runs: NO_RUNS,
  live: NO_RUNS,
  logs: {},
  replay: undefined,
  project: undefined,
  team: undefined,
  connection: "connecting",
  draft: "",
  undo: undefined,
  problem: undefined,
}));

/** Entries can arrive hundreds of times a second. The page is drawn once per frame. */
let queue: HubEntry[] = [];
let scheduled = false;

function flush(): void {
  scheduled = false;
  const entries = queue;
  queue = [];
  if (entries.length === 0) return;
  useStore.setState((state) => {
    const live = applyEntries(state.live, entries);
    const logs = { ...state.logs };
    for (const [runId, news] of Map.groupBy(entries, (entry) => entry.runId)) {
      const log = logs[runId]?.entries ?? [];
      for (const entry of news) log.push(entry);
      logs[runId] = { entries: log };
    }
    return { live, logs, ...(state.replay ? {} : { runs: live }) };
  });
}

/** Nothing happens for hours when a plan waits for approval. Nobody wants to sit through that. */
const LONGEST_PAUSE_MS = 1_000;
const FRAME_MS = 16;
let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * Shows a run as it was after its first `position` entries. The panels draw from the log
 * in any case, so a replay is the same code with fewer entries. Nothing is run again.
 */
export function replayAt(runId: string, position: number, options: Partial<Replay> = {}): void {
  clearTimeout(timer);
  useStore.setState(({ logs, replay, runs }) => {
    const entries = logs[runId]?.entries ?? [];
    const end = Math.min(Math.max(position, 1), entries.length);
    const from = replay?.runId === runId && replay.position <= end ? replay.position : 0;
    return {
      runs: applyEntries(from > 0 ? runs : NO_RUNS, entries.slice(from, end)),
      replay: { playing: false, speed: 5, ...replay, ...options, runId, position: end },
    };
  });
  const { replay } = useStore.getState();
  if (replay?.playing) playOn(replay);
}

function playOn({ runId, position, speed }: Replay): void {
  const entries = useStore.getState().logs[runId]?.entries ?? [];
  let next = position;
  let wait = 0;
  // What happened almost at once is shown at once, so there is one update per frame at most.
  while (next < entries.length && wait < FRAME_MS) {
    const gap = Date.parse(entries[next]?.at ?? "") - Date.parse(entries[next - 1]?.at ?? "");
    wait += Math.min(Math.max(gap || 0, 0), LONGEST_PAUSE_MS) / speed;
    next++;
  }
  if (next === position) replayAt(runId, position, { playing: false });
  else timer = setTimeout(() => replayAt(runId, next), wait);
}

export function stopReplay(): void {
  clearTimeout(timer);
  useStore.setState(({ live }) => ({ replay: undefined, runs: live }));
}

export function connect(): void {
  void followEvents({
    onReset() {
      queue = [];
      clearTimeout(timer);
      useStore.setState({ runs: NO_RUNS, live: NO_RUNS, logs: {}, replay: undefined });
    },
    onEntries(entries) {
      queue.push(...entries);
      if (scheduled) return;
      scheduled = true;
      // A hidden tab gets no animation frames, but should still be up to date.
      if (document.hidden) setTimeout(flush, 250);
      else requestAnimationFrame(flush);
    },
    onStatus: (connection) => useStore.setState({ connection }),
  });
}

/** Runs a request and shows the reason if it is refused. */
export async function attempt(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    useStore.setState({ problem: undefined });
    return true;
  } catch (error) {
    useStore.setState({ problem: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
