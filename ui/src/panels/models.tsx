import {
  DragDropProvider,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
} from "@dnd-kit/react";
import { type ReactNode, useEffect, useState } from "react";
import type { ListedModel } from "../../../src/models/types.js";
import type { TeamChange } from "../../../src/team/team.js";
import { api, type TeamView } from "../api.js";
import { AddProvider } from "../parts/add-provider.js";
import { useStore } from "../store.js";

const EACH_OTHER = "each-other";
/** OpenRouter has hundreds, and nobody reads such a list to the end. */
const SHOWN = 30;

/** The ids are also what a screen reader hears while something is dragged. */
const PLANS = "Plans";
const REVIEWS = "Reviews";
const BACKUP = "Takes over";
const BUDGET = "Budget";

/** The usual ten pixels per key press would take half a minute to reach a role. */
const SENSORS = [PointerSensor, KeyboardSensor.configure({ offset: 40 })];

/** Runs a change, and shows next to the role what is going on and what went wrong. */
type Assign = (role: string, change: TeamChange) => Promise<void>;

export function ModelsPanel() {
  const team = useStore((state) => state.team);
  const [note, setNote] = useState<{ role: string; text: string; bad: boolean }>();
  const busy = note?.bad === false;

  // Another tab may have changed the team since this one was opened.
  useEffect(() => {
    api.team().then(
      (latest) => useStore.setState({ team: latest }),
      () => {},
    );
  }, []);
  if (!team) return null;

  const assign: Assign = async (role, change) => {
    if (busy) return;
    const [name] = Object.values(change).filter((value) => typeof value === "string");
    const isTested = "planner" in change || "backup" in change || name?.includes("/");
    const label = team.agents.find(({ id }) => id === name)?.label ?? name;
    const text = name && isTested ? `Testing ${label} with a tiny task…` : "Saving…";
    setNote({ role, text, bad: false });
    try {
      useStore.setState({ team: await api.changeTeam(change) });
      setNote(undefined);
    } catch (error) {
      setNote({ role, text: error instanceof Error ? error.message : String(error), bad: true });
    }
  };
  const noteFor = (role: string) =>
    note?.role === role && (
      <p className={note.bad ? "problem small" : "quiet"} role={note.bad ? "alert" : "status"}>
        {note.text}
      </p>
    );

  return (
    <DragDropProvider
      sensors={SENSORS}
      onDragEnd={({ canceled, operation: { source, target } }) => {
        if (canceled || !source || !target) return;
        const name = String(source.id);
        const role = String(target.id);
        const change =
          role === PLANS
            ? { planner: name }
            : role === BACKUP
              ? { backup: name }
              : { reviewer: name };
        void assign(role, change);
      }}
    >
      <div className="models">
        {/* These stay in view, so that a model far down the list can still be dragged here. */}
        <section aria-label="Roles" className="roles">
          <Role id={PLANS} accept={["model", "agent"]} hint="Reads the code and splits up the work">
            <ModelName name={team.planner} agents={team.agents} />
            {noteFor(PLANS)}
          </Role>
          <Role
            id={BACKUP}
            accept={["model", "agent"]}
            hint="Steps in if the model that plans fails"
          >
            {team.backup ? (
              <ModelName name={team.backup} agents={team.agents} />
            ) : (
              <p className="member">Nobody</p>
            )}
            {team.backup && (
              <button
                type="button"
                className="link small"
                onClick={() => assign(BACKUP, { backup: null })}
              >
                Do without
              </button>
            )}
            {noteFor(BACKUP)}
          </Role>
          <Role id={REVIEWS} accept={["model", "agent"]} hint="Looks for mistakes before a merge">
            <Reviewer team={team} />
            {team.reviewer !== EACH_OTHER && (
              <button
                type="button"
                className="link small"
                onClick={() => assign(REVIEWS, { reviewer: EACH_OTHER })}
              >
                Let the agents review each other
              </button>
            )}
            {noteFor(REVIEWS)}
          </Role>
        </section>
        <div className="models-list">
          <p className="quiet">
            Drag a model or an agent onto a role, or use the buttons next to it. A change counts
            from the next goal on.
          </p>
          <div className="role">
            <h2>Builds</h2>
            <p className="quiet">Changes the code, each in a copy of its own</p>
            {team.agents.map((agent) => (
              <AgentRow key={agent.id} agent={agent} assign={assign} busy={busy} />
            ))}
            {noteFor("Builds")}
          </div>
          <div className="role">
            <h2>{BUDGET}</h2>
            <p className="quiet">
              The most that one goal may cost. It is counted at API prices, also if you have a plan.
            </p>
            <BudgetField budgetUsd={team.budgetUsd} assign={assign} />
            {noteFor(BUDGET)}
            {team.problem && (
              <p className="problem small" role="alert">
                {team.problem}
              </p>
            )}
          </div>
          <section aria-label="Providers" className="providers">
            {team.providers.map((provider) => (
              <ProviderView key={provider.id} provider={provider} assign={assign} busy={busy} />
            ))}
          </section>
          <AddProvider />
        </div>
      </div>
    </DragDropProvider>
  );
}

function Role(props: { id: string; accept: string | string[]; hint: string; children: ReactNode }) {
  const { id, accept, hint, children } = props;
  const { ref, isDropTarget } = useDroppable({ id, accept });
  return (
    <div ref={ref} className={`role ${isDropTarget ? "is-target" : ""}`}>
      <h2>{id}</h2>
      <p className="quiet">{hint}</p>
      {children}
    </div>
  );
}

function ModelName({ name, agents }: { name: string; agents: TeamView["agents"] }) {
  const [source = "", ...rest] = name.split("/");
  const model = rest.join("/");
  const agent = agents.find(({ id }) => id === source);
  return (
    <p className="member">
      <strong>{model || agent?.label}</strong>
      <small>{agent ? `With your sign-in${model ? ` in ${agent.label}` : ""}` : source}</small>
    </p>
  );
}

function Reviewer({ team: { reviewer, agents } }: { team: TeamView }) {
  if (reviewer.includes("/")) return <ModelName name={reviewer} agents={agents} />;
  const agent = agents.find(({ id }) => id === reviewer);
  return (
    <p className="member">
      <strong>{agent ? agent.label : "The agents, each other"}</strong>
      {agent && <small>Its own work goes to the other agent</small>}
    </p>
  );
}

/** What is dragged. The grip is a button, so it also works with the keyboard. */
function Grip({ id, type, name }: { id: string; type: "model" | "agent"; name: string }) {
  const { ref, handleRef } = useDraggable({ id, type });
  return (
    <span ref={ref} className="chip">
      <button ref={handleRef} type="button" className="grip" aria-label={`Drag ${name}`}>
        ⠿
      </button>
      <span className="chip-name">{name}</span>
    </span>
  );
}

/** Saves when you leave it or press Enter. */
function SavedInput(props: {
  label: string;
  /** The same in short, for the eye. */
  caption?: string;
  placeholder: string;
  value: string | undefined;
  save: (text: string) => void;
}) {
  const { label, caption, placeholder, value = "", save } = props;
  const input = (
    <input
      key={value}
      aria-label={label}
      placeholder={placeholder}
      defaultValue={value}
      onBlur={({ target }) => {
        const text = target.value.trim();
        if (text !== value) save(text);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
  if (!caption) return input;
  return (
    <div className="captioned">
      <span className="quiet small" aria-hidden="true">
        {caption}
      </span>
      {input}
    </div>
  );
}

function BudgetField({ budgetUsd, assign }: { budgetUsd: number | undefined; assign: Assign }) {
  return (
    <div className="budget-field">
      <span aria-hidden="true">$</span>
      <SavedInput
        label="Budget for one goal, in dollars"
        placeholder="No limit"
        value={budgetUsd?.toString()}
        // Zero is refused. NaN would arrive as null, which removes the limit.
        save={(text) => assign(BUDGET, { budgetUsd: text ? Number(text) || 0 : null })}
      />
    </div>
  );
}

function AgentRow(props: { agent: TeamView["agents"][number]; assign: Assign; busy: boolean }) {
  const { agent, assign, busy } = props;
  const { id, label, on, model, easyModel } = agent;
  return (
    <div className="agent-row">
      <div className="row">
        <Grip id={id} type="agent" name={label} />
        <label className="switch">
          <input
            type="checkbox"
            aria-label={`${label} gets tasks`}
            checked={on}
            onChange={() => assign("Builds", { agent: id, on: !on })}
          />
          {on ? "On" : "Off"}
        </label>
      </div>
      <SavedInput
        label={`Model for ${label}`}
        caption="Model"
        placeholder="Its own default"
        value={model}
        save={(text) => assign("Builds", { agent: id, model: text || null })}
      />
      <SavedInput
        label={`Model of ${label} for easy tasks`}
        caption="Easy tasks"
        placeholder="The same"
        value={easyModel}
        save={(text) => assign("Builds", { agent: id, easyModel: text || null })}
      />
      <div className="actions">
        <button
          type="button"
          className="link small"
          disabled={busy}
          onClick={() => assign(PLANS, { planner: id })}
          aria-label={`Let it plan: ${label}`}
        >
          Let it plan
        </button>
        <button
          type="button"
          className="link small"
          disabled={busy}
          onClick={() => assign(BACKUP, { backup: id })}
          aria-label={`Let it take over: ${label}`}
        >
          Let it take over
        </button>
        <button
          type="button"
          className="link small"
          disabled={busy}
          onClick={() => assign(REVIEWS, { reviewer: id })}
          aria-label={`Let it review: ${label}`}
        >
          Let it review
        </button>
      </div>
    </div>
  );
}

function ProviderView(props: {
  provider: TeamView["providers"][number];
  assign: Assign;
  busy: boolean;
}) {
  const { provider, assign, busy } = props;
  const { id, name, baseURL, own, missing } = provider;
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ListedModel[] | string>();
  const [filter, setFilter] = useState("");
  const [problem, setProblem] = useState("");

  const load = () => {
    setModels(undefined);
    api.models(id).then(setModels, (error: Error) => setModels(error.message));
  };
  const remove = () =>
    api.removeProvider(id).then(
      (team) => useStore.setState({ team }),
      (error: Error) => setProblem(error.message),
    );

  const wanted = filter.trim();
  const listed = Array.isArray(models) ? models : [];
  const matching = listed.filter((model) => model.id.toLowerCase().includes(wanted.toLowerCase()));
  // A list can be missing or incomplete, so any name can be typed.
  const typed = wanted && !listed.some((model) => model.id === wanted) ? [{ id: wanted }] : [];
  const shown: ListedModel[] = [...matching.slice(0, SHOWN), ...typed];

  return (
    <details
      className="provider"
      onToggle={({ currentTarget }) => {
        setOpen(currentTarget.open);
        if (currentTarget.open && !missing && !Array.isArray(models)) load();
      }}
    >
      <summary>
        <span className="task-title">{name}</span>
        <span className="agent">{missing ? "No key" : own ? "Yours" : ""}</span>
      </summary>
      {open && (
        <div className="provider-body">
          {own && <code>{baseURL}</code>}
          {missing ? (
            <p>{missing}.</p>
          ) : (
            <>
              {models === undefined && <p className="quiet">Asking {name} for its models…</p>}
              {typeof models === "string" && (
                <div className="actions">
                  <p className="problem small">{models}</p>
                  <button type="button" className="link small" onClick={load}>
                    Try again
                  </button>
                </div>
              )}
              {models !== undefined && (
                <input
                  type="search"
                  aria-label={`Find a model of ${name}`}
                  placeholder="Find a model, or type its name"
                  value={filter}
                  onChange={({ target }) => setFilter(target.value)}
                />
              )}
              <ul className="plain">
                {shown.map((model) => (
                  <ModelRow
                    key={model.id}
                    name={`${id}/${model.id}`}
                    model={model}
                    assign={assign}
                    busy={busy}
                  />
                ))}
              </ul>
              {matching.length > SHOWN && (
                <p className="quiet">
                  {matching.length - SHOWN} more. Type a part of the name to find them.
                </p>
              )}
            </>
          )}
          {own && (
            <button type="button" className="link small" onClick={remove}>
              Remove {name}
            </button>
          )}
          {problem && (
            <p className="problem small" role="alert">
              {problem}
            </p>
          )}
        </div>
      )}
    </details>
  );
}

function ModelRow(props: { name: string; model: ListedModel; assign: Assign; busy: boolean }) {
  const { name, model, assign, busy } = props;
  const { id, contextTokens, price } = model;
  return (
    <li className="row model-row">
      <Grip id={name} type="model" name={id} />
      {contextTokens && (
        <span className="agent" title="How much it can read at once">
          {contextTokens.toLocaleString()} tokens
        </span>
      )}
      {price && (
        <span className="agent" title="For a million tokens in, and a million out">
          ${price.input} / ${price.output}
        </span>
      )}
      <span className="row-actions">
        <button
          type="button"
          className="link small"
          disabled={busy}
          aria-label={`Let ${id} plan`}
          onClick={() => assign(PLANS, { planner: name })}
        >
          Plan
        </button>
        <button
          type="button"
          className="link small"
          disabled={busy}
          aria-label={`Let ${id} take over`}
          onClick={() => assign(BACKUP, { backup: name })}
        >
          Backup
        </button>
        <button
          type="button"
          className="link small"
          disabled={busy}
          aria-label={`Let ${id} review`}
          onClick={() => assign(REVIEWS, { reviewer: name })}
        >
          Review
        </button>
      </span>
    </li>
  );
}
