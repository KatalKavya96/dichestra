import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useState } from "react";
import { api } from "../api.js";
import { type DiffFile, parseDiff } from "../diff.js";
import { count } from "../parts/result-card.js";
import type { ThreadParams } from "./thread.js";

const FIRST_LINES = 400;
const OPEN_FILES = 20;

export function DiffPanel({ params: { runId, threadId } }: IDockviewPanelProps<ThreadParams>) {
  const [files, setFiles] = useState<DiffFile[]>();
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    api.diff(runId, threadId, controller.signal).then(
      (text) => setFiles(parseDiff(text)),
      (error: Error) => {
        if (!controller.signal.aborted) setProblem(error.message);
      },
    );
    return () => controller.abort();
  }, [runId, threadId]);

  if (problem) return <p className="empty">{problem}</p>;
  if (!files) return <p className="empty">Loading the changes…</p>;
  if (files.length === 0) return <p className="empty">No files changed.</p>;
  return (
    <div className="diff">
      <p className="quiet">
        {threadId === "integration"
          ? "Everything that would be merged into your branch."
          : "What this agent wrote at first. Fixes after a review are only in the merged work."}
      </p>
      {files.map((file, index) => (
        <FileDiff key={file.path} file={file} open={index < OPEN_FILES} />
      ))}
    </div>
  );
}

function FileDiff({ file, open }: { file: DiffFile; open: boolean }) {
  const [all, setAll] = useState(false);
  // A gap only means something between two parts, or if git named the place.
  const shown = file.lines.filter(({ kind, text }, index) => kind !== "hunk" || index > 0 || text);
  const lines = all ? shown : shown.slice(0, FIRST_LINES);
  return (
    <details open={open} className="diff-file">
      <summary>
        <code>{file.path}</code>
        {file.note && <span className="quiet">{file.note}</span>}
        <span className="added">+{file.added}</span>
        <span className="removed">−{file.removed}</span>
      </summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: lets the keyboard scroll long lines */}
      <section className="diff-lines" aria-label={`Changes in ${file.path}`} tabIndex={0}>
        <table>
          <tbody>
            {lines.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a diff never move
              <tr key={index} className={line.kind}>
                <td className="line-number">{line.number}</td>
                <td className="sign">
                  {{ add: "+", remove: "−", context: "", hunk: "" }[line.kind]}
                </td>
                <td>{line.kind === "hunk" ? `⋯ ${line.text}` : line.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {lines.length < shown.length && (
        <button type="button" className="link" onClick={() => setAll(true)}>
          Show {count(shown.length - lines.length, "more line")}
        </button>
      )}
    </details>
  );
}
