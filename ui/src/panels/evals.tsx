import { useEffect, useState } from "react";
import {
  type CellResult,
  conclude,
  duration,
  type EvalSetup,
  type Judgement,
  plural,
  type Row,
  summarize,
} from "../../../src/eval/numbers.js";
import { api, type EvalPlan } from "../api.js";
import type { EvalProgress } from "../model.js";
import { attempt, useStore } from "../store.js";

export function EvalsPanel() {
  const progress = useStore(({ runs }) => {
    const id = runs.order.findLast((id) => runs.byId[id]?.evals);
    return runs.byId[id ?? ""]?.evals;
  });
  const replaying = useStore((state) => state.replay !== undefined);
  return (
    <div className="audit">
      {!replaying && <Start />}
      {progress?.setup && <Result setup={progress.setup} progress={progress} />}
    </div>
  );
}

function Start() {
  const [plan, setPlan] = useState<EvalPlan>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () =>
    api.evals().then(
      (answer) => {
        setPlan(answer);
        setProblem("");
      },
      (error: Error) => setProblem(error.message),
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, and then with the button
  useEffect(() => void load(), []);
  const tasks = plan?.tasks ?? [];
  const attempts = plan ? tasks.length * plan.lineups.length * plan.repeat : 0;
  return (
    <section aria-label="Start">
      <p>
        Which agent, model or team works best on this project? Tasks come from its history. Each
        line-up starts from the code as it was before, and the tests of the real commit decide.
      </p>
      {problem && (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {plan && tasks.length === 0 && (
        <p>
          There are no tasks yet. Pick commits that changed code and tests, and run{" "}
          <code>dichestra eval add &lt;commit&gt;</code> in the project.
        </p>
      )}
      {tasks.length > 0 && plan && (
        <>
          <p>
            {plural(tasks.length, "task")} for {plan.lineups.join(", ")}
          </p>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await attempt(() => api.startEval());
              setBusy(false);
            }}
          >
            Start {plural(attempts, "attempt")} for at most ${plan.budgetUsd}
          </button>
        </>
      )}
      <button type="button" className="link small" onClick={load}>
        Read dichestra.evals.json again
      </button>
    </section>
  );
}

function Result({ setup, progress }: { setup: EvalSetup; progress: EvalProgress }) {
  const { cells, checked, running, judged } = progress;
  const usable = setup.tasks.filter(
    ({ id }) => !checked.some(({ task, problem }) => task === id && problem),
  );
  const rows = summarize({ ...setup, tasks: usable }, cells);
  const wanted = usable.length * setup.lineups.length * setup.repeat;
  return (
    <section aria-label="Comparison">
      <h2>Comparison</h2>
      <p>
        {cells.length < wanted
          ? `${cells.length} of ${plural(wanted, "attempt")} finished`
          : conclude(rows, cells)}
      </p>
      {cells.length > 0 && <Rows rows={rows} setup={setup} />}
      <Grid tasks={usable} setup={setup} cells={cells} running={running} />
      {checked
        .filter(({ problem }) => problem)
        .map(({ task, problem }) => (
          <p key={task} className="caution small">
            {task} is left out. {problem}
          </p>
        ))}
      {judged.length > 0 && <Judged judged={judged} />}
    </section>
  );
}

function Rows({ rows, setup }: { rows: Row[]; setup: EvalSetup }) {
  const about = new Map(setup.lineups.map(({ id, about }) => [id, about]));
  return (
    <table className="usage">
      <thead>
        <tr>
          <th scope="col">Line-up</th>
          <th scope="col">Solved</th>
          <th scope="col">Cost of each</th>
          <th scope="col">Typical time</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ lineup, passed, tried, broken, usdPerSolved, medianMs }) => (
          <tr key={lineup}>
            <th scope="row">
              {lineup}
              <span className="quiet small about">{about.get(lineup)}</span>
            </th>
            <td>
              {passed} of {tried}
              {broken > 0 && <span className="caution small about">{broken} could not work</span>}
            </td>
            <td>{usdPerSolved === null ? "-" : `$${usdPerSolved.toFixed(2)}`}</td>
            <td>{medianMs === null ? "-" : duration(medianMs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const MARKS = {
  passed: { icon: "✓", text: "Solved", tone: "passed-mark" },
  failed: { icon: "✕", text: "Not solved", tone: "failed-mark" },
  broken: { icon: "!", text: "Could not work", tone: "caution" },
} as const;

function Grid(props: {
  tasks: EvalSetup["tasks"];
  setup: EvalSetup;
  cells: CellResult[];
  running: EvalProgress["running"];
}) {
  const { tasks, setup, cells, running } = props;
  const failures = cells.filter(({ result }) => result !== "passed");
  return (
    <>
      <table className="usage">
        <thead>
          <tr>
            <th scope="col">Task</th>
            {setup.lineups.map(({ id }) => (
              <th key={id} scope="col">
                {id}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tasks.map(({ id, type }) => (
            <tr key={id}>
              <th scope="row">
                {id} <span className="quiet small">{type}</span>
              </th>
              {setup.lineups.map(({ id: lineup }) => {
                const here = (cell: { task: string; lineup: string }) =>
                  cell.task === id && cell.lineup === lineup;
                return (
                  <td key={lineup}>
                    {cells.filter(here).map(({ attempt, result }) => {
                      const { icon, text, tone } = MARKS[result];
                      return (
                        <span key={attempt} className={tone} title={text}>
                          <span aria-hidden="true">{icon} </span>
                          <span className="visually-hidden">{text}</span>
                        </span>
                      );
                    })}
                    {running.some(here) && <span className="quiet small">working</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {failures.length > 0 && (
        <details>
          <summary>Why {plural(failures.length, "attempt")} failed</summary>
          {failures.map(({ task, lineup, attempt, reason }) => (
            <div key={`${task} ${lineup} ${attempt}`} className="missed-change">
              <p className="quiet">
                {lineup} on {task}
              </p>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: lets the keyboard scroll it */}
              <pre tabIndex={0}>{reason || "No reason was given"}</pre>
            </div>
          ))}
        </details>
      )}
    </>
  );
}

function Judged({ judged }: { judged: Judgement[] }) {
  return (
    <>
      <h2>Where both passed</h2>
      <p className="quiet">
        The judge sees each pair twice, in both orders. If its answer changes with the order, it is
        a tie.
      </p>
      <ul className="findings">
        {judged.map(({ task, lineups, winner, reasons }) => (
          <li key={`${task} ${lineups.join(" ")}`}>
            {task}: {winner ? `${winner} is better` : `${lineups.join(" and ")} are equal`}
            <p className="quiet small">{reasons[0]}</p>
          </li>
        ))}
      </ul>
    </>
  );
}
