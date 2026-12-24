import { execFileSync } from "node:child_process";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "../../src/git.js";
import { type CheckConfig, loadCheckConfig, runCheck } from "../../src/pipeline/checks.js";
import { addCheckout, isInCheckout, mergeIntoCheckout } from "../../src/worktree.js";
import { tempRepo } from "../helpers.js";

const IMAGE = "node:22-alpine";
const dockerWorks = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

async function checkout() {
  const repo = await tempRepo();
  const dir = path.join(repo, "wt");
  await addCheckout(repo, dir, "HEAD");
  return dir;
}

const commitFile = async (repo: string, name: string, text: string) => {
  await writeFile(path.join(repo, name), text);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-qm", name]);
};

it("makes the user choose between a container and this machine", async () => {
  const repo = await tempRepo();
  const load = async (config: string) => {
    await commitFile(repo, "dichestra.json", config);
    return loadCheckConfig(repo, "HEAD");
  };
  expect(await loadCheckConfig(repo, "HEAD")).toBeUndefined();
  await expect(load('{"check": "npm test"}')).rejects.toThrow("runOnHost");
  await expect(load('{"check": "x", "image": "y", "runOnHost": true}')).rejects.toThrow("image");
  await expect(load('{"check": "x", "imagee": "y"}')).rejects.toThrow("imagee");
  await expect(load("{")).rejects.toThrow("not valid JSON");
  expect(await load('{"check": "npm test", "image": "node:22"}')).toMatchObject({
    timeoutMinutes: 10,
  });
});

describe("on this machine", () => {
  const host = (config: Partial<CheckConfig>): CheckConfig => ({
    check: "true",
    runOnHost: true,
    timeoutMinutes: 1,
    ...config,
  });

  it("runs the setup first, and stops if it fails", async () => {
    const dir = await checkout();
    expect(await runCheck(host({ setup: "echo 1 > dep", check: "cat dep" }), dir)).toMatchObject({
      ok: true,
      output: "1",
    });
    expect(await runCheck(host({ setup: "echo no >&2; exit 3" }), dir)).toMatchObject({
      ok: false,
      command: "echo no >&2; exit 3",
      output: "no",
    });
  });

  it("fails a check that takes too long", async () => {
    const config = host({ check: "sleep 30", timeoutMinutes: 0.005 });
    const result = await runCheck(config, await checkout());
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining("Stopped after") });
  });
});

describe.runIf(dockerWorks)("in a container", { timeout: 120_000 }, () => {
  const container = (config: Partial<CheckConfig>): CheckConfig => ({
    check: "true",
    image: IMAGE,
    timeoutMinutes: 2,
    ...config,
  });

  it("sees the checkout, but no network and nothing else of this machine", async () => {
    const dir = await checkout();
    const check = [
      "cat app.txt",
      "echo made > made.txt",
      `test ! -e ${path.dirname(dir)}/app.txt`,
      "ls /sys/class/net",
    ].join(" && ");
    expect(await runCheck(container({ check }), dir)).toMatchObject({
      ok: true,
      output: "one\nlo",
    });
    expect((await stat(path.join(dir, "made.txt"))).uid).toBe(process.getuid?.());
  });

  it("cannot change where git on this machine looks", async () => {
    const dir = await checkout();
    const check = "echo 'gitdir: /work/evil' > .git || rm -f .git || mv .git x";
    expect((await runCheck(container({ check }), dir)).ok).toBe(false);
    expect((await git(dir, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("removes a container that takes too long", async () => {
    const dir = await checkout();
    const check = "trap '' TERM; sleep 100 & wait; sleep 100";
    const result = await runCheck(container({ check, timeoutMinutes: 0.05 }), dir);
    expect(result.ok).toBe(false);
    const args = ["ps", "-aq", "--filter", `volume=${dir}`];
    expect(execFileSync("docker", args, { encoding: "utf8" })).toBe("");
  });

  it("does not blame the code when the container cannot start", async () => {
    const config = container({ image: "dichestra.invalid/none" });
    await expect(runCheck(config, await checkout())).rejects.toThrow("Could not start");
  });
});

it("leaves the user's checkout as it was when a merge fails", async () => {
  const repo = await tempRepo();
  await git(repo, ["checkout", "-qb", "work"]);
  await commitFile(repo, "app.txt", "agents\n");
  const work = (await git(repo, ["rev-parse", "HEAD"])).trim();
  await git(repo, ["checkout", "-q", "main"]);
  expect(await isInCheckout(repo, work)).toBe(false);

  await writeFile(path.join(repo, "app.txt"), "unsaved\n");
  await expect(mergeIntoCheckout(repo, work, "m")).rejects.toThrow("app.txt");
  expect(await git(repo, ["status", "--porcelain"])).toBe(" M app.txt\n");

  await commitFile(repo, "app.txt", "mine\n");
  await expect(mergeIntoCheckout(repo, work, "m")).rejects.toThrow("CONFLICT");
  expect(await git(repo, ["status", "--porcelain"])).toBe("");

  await git(repo, ["reset", "-q", "--hard", "HEAD~1"]);
  await mergeIntoCheckout(repo, work, "m");
  expect(await isInCheckout(repo, work)).toBe(true);
});
