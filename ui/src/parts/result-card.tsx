import { useState } from "react";
import { api } from "../api.js";
import { openDiff } from "../dock.js";
import { hasEnded, type Run } from "../model.js";
import { attempt, useStore } from "../store.js";

/** What came out of checking, reviewing and merging, and the last decision. */
export function ResultCard({ run }: { run: Run }) {
  const [busy, setBusy] = useState(false);
  const replaying = useStore((state) => state.replay !== undefined);
  const { merge, acceptedInto } = run;
  if (!merge) return null;
  const { result, verdicts, checked } = merge;
  const leftOut = verdicts.filter(({ status }) => status === "rejected");
  const findings = verdicts.flatMap(({ id, status, findings }) =>
    findings.map((finding) => ({ ...finding, id, status })),
  );
  const ready = verdicts.filter(({ status }) => status === "merged").length;
  const open = result && hasEnded(run) && !acceptedInto && !replaying;

  const accept = async () => {
    if (!result) return;
    setBusy(true);
    await attempt(() => api.accept(run.id, result.commit));
    setBusy(false);
  };

  return (
    <section className={`card ${open ? "needs-you" : ""}`} aria-label="Result">
      <p className="card-lead">
        {result
          ? `${ready} of ${verdicts.length} tasks are ready, changing ${count(result.files.length, "file")}.`
          : "There is nothing to merge."}
      </p>
      {result && (
        <p className={checked ? "quiet" : "caution"}>
          {checked
            ? "Your project's check passed on the merged work, and another agent reviewed each change."
            : "Nothing was tested, because the project has no dichestra.json. Another agent reviewed each change."}
        </p>
      )}
      {leftOut.length > 0 && (
        <ul className="plain">
          {leftOut.map(({ id, reason }) => (
            <li key={id}>
              <strong>{id}</strong> was left out. {reason}
            </li>
          ))}
        </ul>
      )}
      {findings.length > 0 && (
        <details>
          <summary>{count(findings.length, "review finding")}</summary>
          <ul className="findings">
            {findings.map(({ id, severity, location, problem, evidence }) => (
              <li key={`${id} ${location} ${problem}`}>
                <span className={`severity ${severity}`}>{severity}</span> <code>{location}</code>
                <p>{problem}</p>
                <p className="quiet">{evidence}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
      {acceptedInto && <p className="quiet">Merged into {acceptedInto}.</p>}
      {result && (
        <div className="actions">
          {open && (
            <button type="button" className="primary" disabled={busy} onClick={accept}>
              Merge into my branch
            </button>
          )}
          <button type="button" onClick={() => openDiff(run.id, "integration")}>
            View all changes
          </button>
        </div>
      )}
      {open && (
        <p className="quiet">
          Or later, in a terminal: <code>git merge {result.branch}</code>
        </p>
      )}
    </section>
  );
}

export const count = (number: number, noun: string) =>
  `${number} ${noun}${number === 1 ? "" : "s"}`;
