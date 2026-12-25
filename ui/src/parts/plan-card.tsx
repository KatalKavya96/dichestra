import { useState } from "react";
import { api, type TeamView } from "../api.js";
import type { PlanDecision, Run } from "../model.js";
import { attempt, useStore } from "../store.js";

const DECIDED: Record<PlanDecision["type"], string> = {
  approve: "You approved this plan",
  change: "You asked for changes",
  cancel: "You cancelled this plan",
};

export function PlanCard({ run, number }: { run: Run; number: number }) {
  const submitted = run.plans[number];
  const [changing, setChanging] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const agents = useStore((state) => state.team?.agents);
  const replaying = useStore((state) => state.replay !== undefined);
  if (!submitted) return null;
  const { plan, decision } = submitted;
  const waiting = !decision && run.status === "awaiting_plan" && !replaying;

  const decide = async (choice: PlanDecision) => {
    setBusy(true);
    await attempt(() => api.decidePlan(run.id, number, choice));
    setBusy(false);
  };

  return (
    <section className={`card ${waiting ? "needs-you" : ""}`} aria-label="Plan">
      <p className="card-lead">{plan.summary}</p>
      <ol className="tasks">
        {plan.tasks.map((task) => (
          <li key={task.id}>
            <details open={waiting}>
              <summary>
                <span className="task-title">{task.title}</span>
                {task.difficulty === "easy" && <span className="quiet small easy">easy</span>}
                <AgentName id={task.agent} agents={agents} />
              </summary>
              <p className="prose">{task.goal}</p>
              <dl className="facts">
                <dt>May change</dt>
                <dd>
                  {task.owns.map((path) => (
                    <code key={path}>{path === "." ? "everything" : path}</code>
                  ))}
                </dd>
                <dt>Finished when</dt>
                <dd>{task.done_when}</dd>
                {task.difficulty === "easy" && (
                  <>
                    <dt>Model</dt>
                    <dd>
                      The cheaper one. If its work is not good enough, the usual one corrects it.
                    </dd>
                  </>
                )}
              </dl>
            </details>
          </li>
        ))}
      </ol>
      {decision && (
        <p className="quiet">
          {DECIDED[decision.type]}
          {decision.type === "change" && `: ${decision.feedback}`}
        </p>
      )}
      {waiting && !changing && (
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => decide({ type: "approve" })}
          >
            Start {plan.tasks.length === 1 ? "the agent" : `${plan.tasks.length} tasks`}
          </button>
          {/* The tasks of an audit come from measurements. No model could change them. */}
          {!run.audit && (
            <button type="button" disabled={busy} onClick={() => setChanging(true)}>
              Ask for changes
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => decide({ type: "cancel" })}>
            Cancel
          </button>
        </div>
      )}
      {waiting && changing && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void decide({ type: "change", feedback });
          }}
        >
          <label>
            What should be different?
            <textarea
              // biome-ignore lint/a11y/noAutofocus: the user just asked for this field
              autoFocus
              rows={3}
              value={feedback}
              onChange={(event) => setFeedback(event.target.value)}
            />
          </label>
          <div className="actions">
            <button type="submit" className="primary" disabled={busy || !feedback.trim()}>
              Send to the coordinator
            </button>
            <button type="button" onClick={() => setChanging(false)}>
              Back
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function AgentName({ id, agents }: { id: string; agents: TeamView["agents"] | undefined }) {
  return <span className="agent">{agents?.find((agent) => agent.id === id)?.label ?? id}</span>;
}
