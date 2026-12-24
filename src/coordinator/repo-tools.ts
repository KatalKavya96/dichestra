import { z } from "zod";
import { git } from "../git.js";
import { normalizePath } from "../ownership.js";
import { redact } from "../redact.js";
import { type Tool, ToolError } from "./loop.js";

const MAX_LINES = 400;
const MAX_LISTED = 1_000;
const MAX_MATCHES = 100;
const MAX_LINE_LENGTH = 500;

/** About 100,000 tokens. */
export const READING_BUDGET = 400_000;

/**
 * Read-only access to one commit. Going through git instead of the file system means the
 * coordinator, and so its vendor, never sees untracked files such as .env, and cannot
 * leave the repository through a link or a "..".
 *
 * There is a budget on what the tools return, because history is never trimmed: the way
 * to keep the conversation small is to limit what goes in.
 */
export function repoTools(repo: string, commit: string, budget = READING_BUDGET): Tool[] {
  let left = budget;
  const spend = (text: string): string => {
    if (left <= 0) {
      throw new ToolError("You have used up your reading budget. Plan with what you know.");
    }
    const safe = redact(text);
    const shown = safe.slice(0, left);
    left -= shown.length;
    return shown.length < safe.length ? `${shown}\n[Cut off: reading budget used up]` : shown;
  };
  const clean = (path: string): string => {
    const normalized = normalizePath(path);
    if (normalized === null) throw new ToolError(`"${path}" is not a path in this repository`);
    return normalized;
  };

  const list: Tool = tool({
    name: "list_files",
    description: "List the committed files under a directory, or all of them.",
    input: z.strictObject({ directory: z.string().default(".") }),
    async run({ directory }) {
      const args = ["ls-tree", "-r", "--name-only", "-z", "--full-tree", commit];
      const path = clean(directory);
      const output = await git(repo, path === "." ? args : [...args, "--", path]);
      const files = output.split("\0").filter(Boolean);
      if (files.length === 0) return `No committed files under ${path}`;
      const more = files.length - MAX_LISTED;
      const note = more > 0 ? `\n[${more} more. List a subdirectory to see them.]` : "";
      return spend(files.slice(0, MAX_LISTED).join("\n") + note);
    },
  });

  const read: Tool = tool({
    name: "read_file",
    description: `Read up to ${MAX_LINES} lines of a committed file.`,
    input: z.strictObject({
      path: z.string(),
      from_line: z.number().int().min(1).default(1),
    }),
    async run({ path, from_line }) {
      const file = clean(path);
      const type = await git(repo, ["cat-file", "-t", `${commit}:${file}`]).catch(() => "");
      if (type.trim() !== "blob") throw new ToolError(`${file} is not a committed file`);
      const text = await git(repo, ["cat-file", "blob", `${commit}:${file}`]);
      if (text.includes("\0")) throw new ToolError(`${file} is a binary file`);
      // Redacted before it is cut into lines, so that a key cannot be split across two reads.
      const lines = redact(text).split("\n");
      const end = from_line - 1 + MAX_LINES;
      const more = lines.length - end;
      const note = more > 0 ? `\n[${more} more lines, from line ${end + 1}]` : "";
      return spend(lines.slice(from_line - 1, end).join("\n") + note);
    },
  });

  const search: Tool = tool({
    name: "search_code",
    description: "Find an exact text in the committed files.",
    input: z.strictObject({ text: z.string().min(1) }),
    async run({ text }) {
      const args = ["grep", "-n", "-I", "-F", "--full-name", "-e", text, commit];
      const output = await git(repo, args).catch((error: { code?: number }) => {
        if (error.code === 1) return ""; // git's way of saying "no match"
        throw error;
      });
      const matches = output.split("\n").filter(Boolean);
      if (matches.length === 0) return "No matches";
      const more = matches.length - MAX_MATCHES;
      const note = more > 0 ? `\n[${more} more matches. Search for something narrower.]` : "";
      const shown = matches
        .slice(0, MAX_MATCHES)
        .map((line) => redact(line.slice(commit.length + 1)).slice(0, MAX_LINE_LENGTH));
      return spend(shown.join("\n") + note);
    },
  });

  return [list, read, search];
}

/** Lets TypeScript infer the input type of `run` from the schema. */
export function tool<Schema extends z.ZodType>(definition: Tool<Schema>): Tool {
  return definition as unknown as Tool;
}
