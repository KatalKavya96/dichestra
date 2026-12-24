import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { repoTools } from "../../src/coordinator/repo-tools.js";
import { git } from "../../src/git.js";
import { tempRepo } from "../helpers.js";

async function setup(budget?: number) {
  const repo = await tempRepo();
  await mkdir(path.join(repo, "src"));
  await writeFile(path.join(repo, "src/a.ts"), "const a = 1;\nexport { a };\n");
  await writeFile(path.join(repo, "long.txt"), Array.from({ length: 450 }, (_, i) => i).join("\n"));
  await writeFile(path.join(repo, "config.js"), 'export const password = "hunter2hunter2";\n');
  await symlink("/etc/passwd", path.join(repo, "link"));
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-qm", "files"]);
  await writeFile(path.join(repo, ".env"), "PORT=1\n");
  const commit = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const tools = repoTools(repo, commit, budget);
  return async (name: string, input: Record<string, unknown> = {}) => {
    const tool = tools.find((candidate) => candidate.name === name);
    return tool?.run(tool.input.parse(input));
  };
}

it("lists, reads and searches committed files", async () => {
  const call = await setup();
  expect(await call("list_files", { directory: "src/" })).toBe("src/a.ts");
  expect(await call("read_file", { path: "src/a.ts" })).toContain("const a = 1;");
  expect(await call("search_code", { text: "export { a }" })).toBe("src/a.ts:2:export { a };");
  expect(await call("search_code", { text: "--nothing" })).toBe("No matches");
});

it("cannot see untracked files or anything outside the repository", async () => {
  const call = await setup();
  expect(await call("list_files")).not.toContain(".env");
  await expect(call("read_file", { path: ".env" })).rejects.toThrow("not a committed file");
  await expect(call("read_file", { path: "../x" })).rejects.toThrow("not a path");
  // A link is read as the path it holds, never followed.
  expect(await call("read_file", { path: "link" })).toBe("/etc/passwd");
});

it("redacts secrets that were committed", async () => {
  const call = await setup();
  expect(await call("read_file", { path: "config.js" })).not.toContain("hunter2");
  expect(await call("search_code", { text: "password" })).not.toContain("hunter2");
});

it("reads long files in parts", async () => {
  const call = await setup();
  expect(await call("read_file", { path: "long.txt" })).toContain("[50 more lines, from line 401]");
  expect(await call("read_file", { path: "long.txt", from_line: 401 })).toMatch(/^400\n/);
});

it("stops giving out text when the budget is spent", async () => {
  const call = await setup(20);
  expect(await call("read_file", { path: "src/a.ts" })).toContain("reading budget used up");
  await expect(call("list_files")).rejects.toThrow("reading budget");
});
