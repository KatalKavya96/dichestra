import { useState } from "react";
import { isSerious, number, percent, score } from "../../../src/audit/numbers.js";
import { api } from "../api.js";
import type { Measured } from "../model.js";
import { attempt, useStore } from "../store.js";

export function AuditPanel() {
  const audit = useStore(({ runs }) => {
    const id = runs.order.findLast((id) => runs.byId[id]?.audit);
    return runs.byId[id ?? ""]?.audit;
  });
  const replaying = useStore((state) => state.replay !== undefined);
  return (
    <div className="audit">
      {!replaying && <Start />}
      {audit?.after && <Result measured={audit.after} title="With the new work" />}
      {audit?.before && (
        <Result measured={audit.before} title={audit.after ? "Before" : "As it is"} />
      )}
    </div>
  );
}

function Start() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const paths = text.split(/[\s,]+/).filter(Boolean);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        await attempt(() => api.startAudit(paths));
        setBusy(false);
      }}
    >
      <p>
        An audit makes small changes to your Python code, one at a time, and runs your tests on
        each. A change that no test notices is a mistake that nobody would notice either.
      </p>
      <label>
        Files or folders with code
        <input
          value={text}
          placeholder="src/payments"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <button type="submit" className="primary" disabled={busy || paths.length === 0}>
        Measure
      </button>
      <p className="quiet">
        Measuring uses no model and costs nothing. You are asked before an agent starts.
      </p>
    </form>
  );
}

function Result({ measured, title }: { measured: Measured; title: string }) {
  const { coverage, mutants, unsafe } = measured;
  const serious = unsafe.filter(isSerious);
  const missed = Map.groupBy(mutants.survivors, ({ file }) => file);
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <p>{score(mutants)}</p>
      {mutants.total > mutants.tested && (
        <p className="quiet">
          {mutants.tested} of {mutants.total} possible changes were tried, to save time.
        </p>
      )}
      {coverage.length > 0 && (
        <table className="usage">
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Lines that tests run</th>
              <th scope="col">Changes missed</th>
            </tr>
          </thead>
          <tbody>
            {coverage.map(({ file, lines, covered }) => (
              <tr key={file}>
                <th scope="row">
                  <code>{file}</code>
                </th>
                <td>{percent(covered, lines)}</td>
                <td>{missed.get(file)?.length ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {[...missed].map(([file, survivors]) => (
        <details key={file}>
          <summary>
            {number(survivors.length, "missed change")} in <code>{file}</code>
          </summary>
          {survivors.map(({ name, line, reached, diff }) => (
            <div key={name} className="missed-change">
              <p className="quiet">
                {line === null ? "" : `Line ${line}. `}
                {reached ? "Tests run this and do not notice." : "No test runs this."}
              </p>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: lets the keyboard scroll it */}
              <pre tabIndex={0}>{changedLines(diff)}</pre>
            </div>
          ))}
        </details>
      ))}
      {serious.length > 0 && (
        <ul className="findings">
          {serious.map(({ rule, file, line, severity, problem, code }) => (
            <li key={`${rule} ${file} ${line}`}>
              <span className={severity === "high" ? "problem small" : "caution small"}>
                {severity === "high" ? "High risk" : "Medium risk"}
              </span>{" "}
              <code>
                {file}:{line}
              </code>
              <p>{problem}</p>
              <code>{code}</code>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The rest of the function is not needed to see what the change is. */
const changedLines = (diff: string) =>
  diff
    .split("\n")
    .filter((line) => /^[-+](?!--|\+\+)/.test(line))
    .join("\n");
