import { useEffect, useState } from "react";
import { dollars } from "../../../src/budget/budget.js";
import { showPanel } from "../dock.js";
import { type BudgetState, hasEnded, type UsageRow } from "../model.js";
import { count } from "../parts/result-card.js";
import { Status } from "../parts/status.js";
import { useStore } from "../store.js";

export function MeterPanel() {
  const run = useStore(({ runs }) => runs.byId[runs.order.at(-1) ?? ""]);
  if (!run) return <p className="empty">Usage of the current goal shows up here.</p>;
  const rows = Object.values(run.usage);
  return (
    <div className="meter">
      <div className="thread-foot">
        <Status value={run.status} />
        <Elapsed from={run.startedAt} to={run.endedAt} running={!hasEnded(run)} />
      </div>
      {run.budget && <BudgetBar budget={run.budget} />}
      {rows.length > 0 && (
        <table className="usage">
          <thead>
            <tr>
              <th scope="col">Used by</th>
              <th scope="col">Tokens in</th>
              <th scope="col">From cache</th>
              <th scope="col">Tokens out</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <Row key={row.name} row={row} model={run.model} />
            ))}
          </tbody>
        </table>
      )}
      <p className="quiet">
        Agents report what they used when a step ends, so work in progress is missing here. Vendors
        count tokens and cost in their own ways, which is why there is no total.{" "}
        <button type="button" className="link" onClick={() => showPanel("accounts")}>
          What the vendors say about your accounts
        </button>
      </p>
    </div>
  );
}

/** The numbers are written out too, because a bar alone says little and nothing to some. */
function BudgetBar({ budget: { limit, spent, held } }: { budget: BudgetState }) {
  const share = (usd: number) => `${Math.min(100, (usd / limit) * 100)}%`;
  return (
    <section aria-label="Budget" className="budget">
      <div className="budget-bar" aria-hidden="true">
        <span style={{ width: share(spent) }} />
        <span className="held" style={{ width: share(held) }} />
      </div>
      <p>
        <strong>{dollars(spent)}</strong> of {dollars(limit)} spent
        {held > 0 && `, ${dollars(held)} set aside for work in progress`}
      </p>
      <p className="quiet">
        An estimate at API prices, too high rather than too low. A plan is not billed for this.
      </p>
    </section>
  );
}

function Row({ row, model }: { row: UsageRow; model: string | undefined }) {
  const { name, usage, costUsd, unreported, calls } = row;
  const known = unreported < calls;
  const number = (value: number) => (known ? value.toLocaleString() : "unknown");
  return (
    <tr>
      <th scope="row">
        {name}
        {name === "Coordinator" && model && <small>{model}</small>}
        {unreported > 0 && known && <small>{count(unreported, "step")} not reported</small>}
      </th>
      <td>{number(usage.inputTokens)}</td>
      <td>{number(usage.cachedInputTokens)}</td>
      <td>{number(usage.outputTokens)}</td>
      <td>
        {costUsd === null ? "unknown" : `$${costUsd.toFixed(costUsd < 1 ? 4 : 2)}`}
        {costUsd !== null && <small>its own estimate</small>}
      </td>
    </tr>
  );
}

function Elapsed(props: { from: string; to: string | undefined; running: boolean }) {
  const { from, to, running } = props;
  const [now, setNow] = useState(Date.now);
  const replayTime = useStore(({ replay, logs }) => {
    if (!replay) return undefined;
    return Date.parse(logs[replay.runId]?.entries[replay.position - 1]?.at ?? "") || undefined;
  });
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!running && !to) return null; // an interrupted run, whose end nobody saw
  const end = to ? Date.parse(to) : (replayTime ?? now);
  const seconds = Math.max(0, Math.round((end - Date.parse(from)) / 1000));
  const minutes = Math.floor(seconds / 60);
  return (
    <span className="elapsed">
      {minutes > 0 && `${minutes} min `}
      {seconds % 60} s
    </span>
  );
}
