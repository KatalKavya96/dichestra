import { useEffect, useState } from "react";
import { type Runs, waitingForUser } from "../model.js";
import { useStore } from "../store.js";
import { statusText } from "./status.js";

const NEEDS_YOU = {
  plan: "A plan is waiting for your approval",
  result: "Finished work is waiting for you to merge it",
};

/** Tells screen readers about changes of status. The stream itself would be far too much. */
export function Announcer() {
  const [text, setText] = useState({ polite: "", urgent: "" });

  useEffect(
    () =>
      useStore.subscribe(({ live }, { live: before }) => {
        if (live === before) return;
        const news = changes(before, live);
        if (news.polite || news.urgent) setText(news);
      }),
    [],
  );

  return (
    <>
      <div className="visually-hidden" role="status">
        {text.polite}
      </div>
      <div className="visually-hidden" role="alert">
        {text.urgent}
      </div>
    </>
  );
}

function changes(before: Runs, after: Runs) {
  const id = after.order.at(-1) ?? "";
  const run = after.byId[id];
  const old = before.byId[id];
  // Nothing before means the page just loaded, and all of it is history.
  if (!run || !old || run === old) return { polite: "", urgent: "" };
  const lines = run.threadIds.flatMap((threadId) => {
    const thread = run.threads[threadId];
    if (!thread || thread.status === old.threads[threadId]?.status) return [];
    return [`${thread.id}: ${statusText(thread.status)}`];
  });
  if (run.status !== old.status) lines.push(statusText(run.status));
  const kind = waitingForUser(after)[0]?.kind;
  const urgent = kind && kind !== waitingForUser(before)[0]?.kind ? NEEDS_YOU[kind] : "";
  return { polite: lines.join(". "), urgent };
}
