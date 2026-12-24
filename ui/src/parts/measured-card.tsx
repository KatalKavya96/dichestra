import { isSerious, number, score } from "../../../src/audit/numbers.js";
import { showPanel } from "../dock.js";
import type { Measured, Run } from "../model.js";

/** One measurement in the chat. The "Audit" panel has the details. */
export function MeasuredCard({ run, when }: { run: Run; when: Measured["when"] }) {
  const measured = run.audit?.[when];
  if (!measured) return null;
  const serious = measured.unsafe.filter(isSerious).length;
  const text = score(measured.mutants);
  return (
    <section className="card" aria-label={when === "before" ? "Before" : "After"}>
      <p className="card-lead">
        {when === "after" && "With the new work: "}
        {when === "after" ? text.replace(/^The/, "the") : text}
      </p>
      <p className="quiet">
        {serious === 0
          ? "Bandit found no serious problem in the code."
          : `Bandit found ${number(serious, "place")} in the code that could be unsafe.`}{" "}
        <button type="button" className="link" onClick={() => showPanel("audit")}>
          Details
        </button>
      </p>
    </section>
  );
}
