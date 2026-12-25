import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { api } from "../api.js";
import { openDiff, openThread, openTrace, showPanel } from "../dock.js";
import { type ChatItem, hasEnded, type Run } from "../model.js";
import { describe } from "../parts/describe.js";
import { MeasuredCard } from "../parts/measured-card.js";
import { PlanCard } from "../parts/plan-card.js";
import { count, ResultCard } from "../parts/result-card.js";
import { useFollow } from "../parts/scroll.js";
import { Status } from "../parts/status.js";
import { attempt, useStore } from "../store.js";

export function ChatPanel() {
  const order = useStore((state) => state.runs.order);
  const live = useStore((state) => state.connection !== "connecting");
  const replaying = useStore((state) => state.replay !== undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const { follow, onScroll } = useFollow(scroller);

  useEffect(() => {
    const content = scroller.current?.firstElementChild;
    if (!content) return;
    const observer = new ResizeObserver(follow);
    observer.observe(content);
    return () => observer.disconnect();
  }, [follow]);

  return (
    <div className="chat">
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat-content">
          {live && order.length === 0 && <Welcome />}
          {order.map((id) => (
            <RunView key={id} id={id} />
          ))}
        </div>
      </div>
      {!replaying && <Composer />}
    </div>
  );
}

function Welcome() {
  const project = useStore((state) => state.project);
  const team = useStore((state) => state.team);
  if (!project || !team) return null;
  const working = team.agents.filter(({ on }) => on).map(({ label }) => label);
  return (
    <div className="welcome">
      <h1>What should change in {project.name}?</h1>
      <p>
        The coordinator reads the code and proposes a plan. {working.join(" and ")}{" "}
        {working.length === 1 ? "starts" : "start"} when you approve it, and nothing reaches your
        branch until you say so.
      </p>
      {team.problem && <p className="caution">{team.problem}.</p>}
      <p>
        <button type="button" className="link" onClick={() => showPanel("models")}>
          Choose who plans, builds and reviews
        </button>
      </p>
      <p>
        <button type="button" className="link" onClick={() => showPanel("audit")}>
          Find out what your Python tests miss
        </button>
      </p>
      <p>
        <button type="button" className="link" onClick={() => showPanel("evals")}>
          Compare agents and models on your own history
        </button>
      </p>
    </div>
  );
}

function RunView({ id }: { id: string }) {
  const run = useStore((state) => state.runs.byId[id]);
  if (!run) return null;
  return (
    <article className="run">
      {run.goal === null ? (
        <p className="quiet">A run started from the terminal</p>
      ) : (
        <p className="you">{run.goal}</p>
      )}
      {run.items.map((item) => (
        <Item key={item.seq} run={run} item={item} />
      ))}
      {run.error && <p className="problem">{run.error}</p>}
      <div className="thread-foot">
        <Status value={run.status} />
        <button type="button" className="link small" onClick={() => openTrace(id)}>
          Trace
        </button>
      </div>
    </article>
  );
}

function Item({ run, item }: { run: Run; item: ChatItem }) {
  switch (item.kind) {
    case "message":
      return (
        <div className="prose coordinator">
          {/* A model wrote this. It gets no images, and links never open by themselves. */}
          <Markdown
            disallowedElements={["img"]}
            components={{
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noreferrer">
                  {children}
                </a>
              ),
            }}
          >
            {item.text}
          </Markdown>
        </div>
      );
    case "tools":
      return <p className="quiet">Looked at the code ({count(item.count, "step")})</p>;
    case "plan":
      return <PlanCard run={run} number={item.number} />;
    case "measured":
      return <MeasuredCard run={run} when={item.when} />;
    case "evals": {
      const { setup, cells = [] } = run.evals ?? {};
      return (
        <p className="quiet">
          {setup ? `${count(cells.length, "attempt")} finished. ` : "Checking the tasks. "}
          <button type="button" className="link" onClick={() => showPanel("evals")}>
            Details
          </button>
        </p>
      );
    }
    case "switched":
      return (
        <p className="quiet">
          {item.from} failed, so {item.to} takes over: {item.reason}
        </p>
      );
    case "threads":
      return (
        <ul className="threads" aria-label="Tasks">
          {run.threadIds.map((id) => (
            <ThreadCard key={id} runId={run.id} threadId={id} />
          ))}
        </ul>
      );
    case "result":
      return <ResultCard run={run} />;
  }
}

function ThreadCard({ runId, threadId }: { runId: string; threadId: string }) {
  const thread = useStore((state) => state.runs.byId[runId]?.threads[threadId]);
  if (!thread) return null;
  // The status below already says how it ended.
  const last = thread.items.findLast(({ event }) => event.type !== "verdict");
  const { label, text } = last ? describe(last.event) : { label: "", text: "" };
  return (
    <li className="card thread-card">
      <div className="thread-head">
        <button type="button" className="link" onClick={() => openThread(runId, threadId)}>
          {thread.title}
        </button>
        <span className="agent">{thread.agent}</span>
      </div>
      <p className="latest">{[label, text.split("\n")[0]].filter(Boolean).join(" ") || " "}</p>
      <div className="thread-foot">
        <Status value={thread.status} />
        {thread.files.length > 0 && (
          <button type="button" className="link small" onClick={() => openDiff(runId, threadId)}>
            {count(thread.files.length, "file")} changed
          </button>
        )}
        {thread.outsideOwnership.length > 0 && (
          <span className="caution small">
            {count(thread.outsideOwnership.length, "file")} outside its task
          </span>
        )}
      </div>
    </li>
  );
}

function Composer() {
  const text = useStore((state) => state.draft);
  const setText = (draft: string) => useStore.setState({ draft });
  const [busy, setBusy] = useState(false);
  const active = useStore(({ live }) => {
    const run = live.byId[live.order.at(-1) ?? ""];
    return run && run.goal !== null && !hasEnded(run) ? run.id : undefined;
  });

  const submit = async () => {
    if (!text.trim() || busy || active) return;
    setBusy(true);
    if (await attempt(() => api.startGoal(text))) setText("");
    setBusy(false);
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <textarea
        aria-label="Goal"
        rows={2}
        placeholder={active ? "You can give the next goal when this one ends" : "Describe a goal"}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Enter also confirms a word in Chinese, Japanese and Korean input.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void submit();
        }}
      />
      {active ? (
        <button type="button" onClick={() => attempt(() => api.cancel(active))}>
          Stop
        </button>
      ) : (
        <button type="submit" className="primary" disabled={!text.trim() || busy}>
          Send
        </button>
      )}
    </form>
  );
}
