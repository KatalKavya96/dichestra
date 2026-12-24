import "dockview-react/dist/styles/dockview.css";
import "./style.css";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { api } from "./api.js";
import { Dock, onDockKey, showPanel } from "./dock.js";
import { waitingForUser } from "./model.js";
import { Announcer } from "./parts/announcer.js";
import { PanelMenu } from "./parts/panel-menu.js";
import { ReplayBar } from "./parts/replay-bar.js";
import { UndoToast } from "./parts/undo.js";
import { connect, stopReplay, useStore } from "./store.js";

function App() {
  const connection = useStore((state) => state.connection);
  useEffect(() => {
    api.team().then(
      (team) => useStore.setState({ team }),
      () => {},
    );
    api.project().then(
      (project) => {
        document.title = `${project.name} · Dichestra`;
        useStore.setState({ project });
      },
      () => {}, // the event stream reports the same problem
    );
  }, []);

  if (connection === "refused") {
    return (
      <main className="empty">
        <h1>This link does not work</h1>
        <p>
          Open the link that <code>dichestra ui</code> printed in the terminal. It changes each time
          you start it.
        </p>
      </main>
    );
  }
  return (
    <>
      <TopBar />
      <Problem />
      <ReplayBar />
      <main className="workspace">
        <Dock />
      </main>
      <UndoToast />
      <Announcer />
    </>
  );
}

function TopBar() {
  const project = useStore((state) => state.project);
  const reconnecting = useStore((state) => state.connection === "reconnecting");
  const waiting = useStore((state) => waitingForUser(state.live).length > 0);
  return (
    <header className="topbar">
      <strong>Dichestra</strong>
      <span className="project">{project?.name}</span>
      {reconnecting && (
        <span className="caution" role="status">
          Connection lost. Trying again. Is Dichestra still running in the terminal?
        </span>
      )}
      <span className="spacer" />
      {waiting && (
        <button type="button" className="attention" onClick={showWaiting}>
          Needs you
        </button>
      )}
      <PanelMenu />
    </header>
  );
}

/** What waits is in the present, so a replay has to end first. */
function showWaiting(): void {
  stopReplay();
  showPanel("approvals");
}

function Problem() {
  const problem = useStore((state) => state.problem);
  if (!problem) return null;
  return (
    <div className="banner" role="alert">
      <span>{problem}</span>
      <button type="button" onClick={() => useStore.setState({ problem: undefined })}>
        Dismiss
      </button>
    </div>
  );
}

addEventListener("keydown", onDockKey);

connect();
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
