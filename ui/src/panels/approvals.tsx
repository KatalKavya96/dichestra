import { useShallow } from "zustand/react/shallow";
import { waitingForUser } from "../model.js";
import { PlanCard } from "../parts/plan-card.js";
import { ResultCard } from "../parts/result-card.js";
import { useStore } from "../store.js";

export function ApprovalsPanel() {
  const waiting = useStore(useShallow((state) => waitingForUser(state.runs).map(({ run }) => run)));
  const [run] = waiting;
  if (!run) {
    return (
      <p className="empty">Nothing needs you. Plans to approve and work to merge show up here.</p>
    );
  }
  const number = Math.max(...Object.keys(run.plans).map(Number));
  return (
    <div className="approvals">
      <p className="quiet">{run.goal ?? "A run started from the terminal"}</p>
      {run.status === "awaiting_plan" ? (
        <PlanCard key={number} run={run} number={number} />
      ) : (
        <ResultCard run={run} />
      )}
    </div>
  );
}
