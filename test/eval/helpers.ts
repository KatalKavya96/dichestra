import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { git } from "../../src/git.js";
import { claudeResult, codexTurn, tempRepo } from "../helpers.js";

/** A project whose tests are shell scripts, with one commit that fixed a bug. */
export async function projectWithHistory(message = "Fix the greeting (#12)") {
  const repo = await tempRepo();
  const write = async (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
      await writeFile(path.join(repo, name), text);
    }
  };
  const commit = async (text: string) => {
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-qm", text]);
    return (await git(repo, ["rev-parse", "HEAD"])).trim();
  };
  await write({ "greet.txt": "helo\n", "test/old.test.sh": "test -f greet.txt\n" });
  await commit("Greet");
  await write({
    "greet.txt": "hello, the real solution\n",
    "test/greet.test.sh": "grep -q ^hello greet.txt\n",
  });
  const solution = await commit(message);
  const check = "for t in test/*.sh; do sh $t || exit 1; done";
  await write({ "dichestra.json": JSON.stringify({ check, runOnHost: true }) });
  await commit("Say how to check");
  return { repo, solution, write, commit };
}

const emit = { claude: [claudeResult()], codex: [codexTurn] };
type Script = Record<string, unknown>;

/** A prompt that makes the two stand-in agents behave differently. */
export const prompt = (claude: Script, codex: Script) =>
  JSON.stringify({
    claude: { emit: emit.claude, ...claude },
    codex: { emit: emit.codex, ...codex },
  });
