import { create } from "zustand";
import { followEvents, type Project } from "./api.js";
import { applyEntries, type HubEntry, NO_RUNS, type Runs } from "./model.js";

interface State {
  runs: Runs;
  project: Project | undefined;
  connection: "connecting" | "live" | "reconnecting" | "refused";
  /** The last request that went wrong, shown until it is dismissed. */
  problem: string | undefined;
}

export const useStore = create<State>(() => ({
  runs: NO_RUNS,
  project: undefined,
  connection: "connecting",
  problem: undefined,
}));

/** Entries can arrive hundreds of times a second. The page is drawn once per frame. */
let queue: HubEntry[] = [];
let scheduled = false;

function flush(): void {
  scheduled = false;
  const entries = queue;
  queue = [];
  if (entries.length > 0) {
    useStore.setState(({ runs }) => ({ runs: applyEntries(runs, entries) }));
  }
}

export function connect(): void {
  void followEvents({
    onReset() {
      queue = [];
      useStore.setState({ runs: NO_RUNS });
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
