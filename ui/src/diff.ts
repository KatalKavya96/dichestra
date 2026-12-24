export interface DiffLine {
  kind: "add" | "remove" | "context" | "hunk";
  text: string;
  /** Line number in the new file, or in the old one for a removed line. */
  number?: number;
}

export interface DiffFile {
  path: string;
  note: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

/** Splits git's diff output into files and lines. */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldLine = 0;
  let newLine = 0;
  // Lines left in the current hunk. Inside one, "--- x" is a removed line, not a header.
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of text.split("\n")) {
    if (file && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("+")) {
        file.lines.push({ kind: "add", text: line.slice(1), number: newLine++ });
        file.added++;
        newLeft--;
      } else if (line.startsWith("-")) {
        file.lines.push({ kind: "remove", text: line.slice(1), number: oldLine++ });
        file.removed++;
        oldLeft--;
      } else if (!line.startsWith("\\")) {
        file.lines.push({ kind: "context", text: line.slice(1), number: newLine++ });
        oldLine++;
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const start = /^diff --git (?:"?a\/.*"? )"?b\/(.*?)"?$/.exec(line);
    if (start) {
      file = { path: start[1] ?? "", note: "", added: 0, removed: 0, lines: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      oldLeft = Number(hunk[2] ?? 1);
      newLine = Number(hunk[3]);
      newLeft = Number(hunk[4] ?? 1);
      file.lines.push({ kind: "hunk", text: hunk[5] ?? "" });
    } else if (line.startsWith("new file")) file.note = "new";
    else if (line.startsWith("deleted file")) file.note = "deleted";
    else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files")) {
      file.note = file.note ? `${file.note}, binary` : "binary";
    }
  }
  return files;
}
