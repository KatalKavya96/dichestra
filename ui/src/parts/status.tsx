import type { RunStatus, ThreadStatus } from "../model.js";

type Tone = "active" | "waiting" | "good" | "bad" | "quiet";

const STATUS: Record<RunStatus | ThreadStatus, { tone: Tone; icon: string; text: string }> = {
  starting: { tone: "active", icon: "●", text: "Starting" },
  planning: { tone: "active", icon: "●", text: "Planning" },
  comparing: { tone: "active", icon: "●", text: "Comparing" },
  measuring: { tone: "active", icon: "●", text: "Measuring the tests" },
  awaiting_plan: { tone: "waiting", icon: "?", text: "Waiting for you" },
  working: { tone: "active", icon: "●", text: "Working" },
  merging: { tone: "active", icon: "●", text: "Checking and merging" },
  summing_up: { tone: "active", icon: "●", text: "Summing up" },
  done: { tone: "quiet", icon: "✓", text: "Done" },
  cancelled: { tone: "quiet", icon: "–", text: "Stopped" },
  interrupted: { tone: "quiet", icon: "–", text: "Interrupted" },
  failed: { tone: "bad", icon: "✕", text: "Failed" },
  finished: { tone: "quiet", icon: "✓", text: "Finished" },
  reviewing: { tone: "active", icon: "●", text: "In review" },
  fixing: { tone: "active", icon: "●", text: "Fixing" },
  adapting: { tone: "active", icon: "●", text: "Resolving with other work" },
  merged: { tone: "good", icon: "✓", text: "Ready" },
  rejected: { tone: "bad", icon: "✕", text: "Left out" },
  unchanged: { tone: "quiet", icon: "–", text: "No changes" },
  stopped: { tone: "quiet", icon: "–", text: "Stopped" },
};

export const statusText = (status: RunStatus | ThreadStatus) => STATUS[status].text;

export function Status({ value }: { value: RunStatus | ThreadStatus }) {
  const { tone, icon, text } = STATUS[value];
  return (
    <span className={`status ${tone}`}>
      <span className="status-icon" aria-hidden="true">
        {icon}
      </span>
      {text}
    </span>
  );
}
