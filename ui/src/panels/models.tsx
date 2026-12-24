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
    const name = "planner" in change ? change.planner : "reviewer" in change ? change.reviewer : "";
    const text = name.includes("/") ? `Testing ${name} with a tiny task…` : "Saving…";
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
        const change = target.id === PLANS ? { planner: name } : { reviewer: name };
        void assign(String(target.id), change);
      }}
    >
      <div className="models">
        {/* These stay in view, so that a model far down the list can still be dragged here. */}
        <section aria-label="Roles" className="roles">
          <Role id={PLANS} accept="model" hint="Reads the code and splits up the work">
            <ModelName name={team.planner} />
            {noteFor(PLANS)}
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
              <AgentRow key={agent.id} agent={agent} assign={assign} />
            ))}
            {noteFor("Builds")}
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

function ModelName({ name }: { name: string }) {
  const slash = name.indexOf("/");
  return (
    <p className="member">
      <strong>{name.slice(slash + 1)}</strong>
      <small>{name.slice(0, slash)}</small>
    </p>
  );
}

function Reviewer({ team: { reviewer, agents } }: { team: TeamView }) {
  if (reviewer.includes("/")) return <ModelName name={reviewer} />;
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

function AgentRow({ agent, assign }: { agent: TeamView["agents"][number]; assign: Assign }) {
  const { id, label, on, model = "" } = agent;
  const save = (text: string) => {
    const chosen = text.trim();
    if (chosen !== model) void assign("Builds", { agent: id, model: chosen || null });
  };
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
      <input
        key={model}
        aria-label={`Model for ${label}`}
        placeholder="Model: its own default"
        defaultValue={model}
        onBlur={({ target }) => save(target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      <button
        type="button"
        className="link small"
        onClick={() => assign(REVIEWS, { reviewer: id })}
        aria-label={`Let it review: ${label}`}
      >
        Let it review
      </button>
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
  const { id, contextTokens } = model;
  return (
    <li className="row model-row">
      <Grip id={name} type="model" name={id} />
      {contextTokens && (
        <span className="agent" title="How much it can read at once">
          {contextTokens.toLocaleString()} tokens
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
          aria-label={`Let ${id} review`}
          onClick={() => assign(REVIEWS, { reviewer: name })}
        >
          Review
        </button>
      </span>
    </li>
  );
}
