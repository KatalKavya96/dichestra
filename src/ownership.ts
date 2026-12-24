/**
 * Ownership is a list of files and directories, not glob patterns, because for plain
 * paths "do these overlap?" has an exact and cheap answer.
 */

/** Cleans up a path a model wrote, or returns null if it leaves the repository. */
export function normalizePath(path: string): string | null {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (path.startsWith("/") || parts.includes("..") || /[*?\\]/.test(path)) return null;
  return parts.join("/") || ".";
}

/** Whether a file or directory lies within an owned path. Both must be normalized. */
export function covers(owned: string, path: string): boolean {
  return owned === "." || owned === path || path.startsWith(`${owned}/`);
}

export function filesOutside(owned: string[], files: string[]): string[] {
  return files.filter((file) => !owned.some((path) => covers(path, file)));
}
