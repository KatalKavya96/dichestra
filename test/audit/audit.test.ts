import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claudeCodeAdapter } from "../../src/agents/claude-code.js";
import { codexAdapter } from "../../src/agents/codex.js";
import { audit, type Measured } from "../../src/audit/audit.js";
import type { Plan } from "../../src/coordinator/plan.js";
import { git } from "../../src/git.js";
import { claudeResult, codexTurn, FAKE_AGENT, tempRepo } from "../helpers.js";

const pythonWorks = (() => {
  try {
    const code = "import sys, venv, ensurepip; sys.exit(sys.version_info < (3, 10))";
    execFileSync("python3", ["-c", code], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const PRICING = `def discount(total, member):
    rate = 0.1 if total >= 100 else 0.0
    if member:
        rate += 0.05
    return round(total * (1 - rate), 2)
`;
const FILES = `import subprocess


def archive(name):
    return subprocess.call("echo " + name, shell=True)
`;
const FIXED = `import subprocess


def archive(name):
    return subprocess.call(["echo", name])
`;
const files = {
  "shop/__init__.py": "",
  "shop/pricing.py": PRICING,
  "shop/files.py": FILES,
  "tests/test_pricing.py":
    "from shop.pricing import discount\n\n\ndef test_discount():\n    assert discount(200, False) == 180\n",
  "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["."]\n',
  ".gitignore": "__pycache__\n.venv\n",
};
const GOOD_TEST = `from shop.pricing import discount


def test_limit():
    assert discount(100, False) == 90
    assert discount(99, False) == 99


def test_member():
    assert discount(10, True) == 9.5
`;
const USELESS_TEST = `from shop.pricing import discount


def test_nothing():
    assert discount(200, False) == 180
`;
const PROOF = `import os

from shop.files import archive


def test_name_is_not_a_command(tmp_path):
    archive(f"x; touch {tmp_path}/hacked")
    assert not os.path.exists(tmp_path / "hacked")
`;

describe.runIf(pythonWorks)("an audit", { timeout: 240_000 }, () => {
  /** Real tools, installed once for all tests here. */
  let venv: string | undefined;
  beforeAll(async () => {
    venv = await mkdtemp(path.join(tmpdir(), "dichestra-venv-"));
    execFileSync("python3", ["-m", "venv", venv]);
  }, 60_000);
  afterAll(async () => {
    if (venv) await rm(venv, { recursive: true, force: true });
  });

  async function project(extra: Record<string, string> = {}) {
    const repo = await tempRepo();
    // A link, because the audit installs its tools into the project's own environment.
    const setup = `ln -sfn ${venv} .venv && .venv/bin/python -m pip install -q pytest`;
    const config = { setup, check: ".venv/bin/python -m pytest -q", runOnHost: true };
    const all = { ...files, "dichestra.json": JSON.stringify(config), ...extra };
    for (const [name, text] of Object.entries(all)) {
      await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
      await writeFile(path.join(repo, name), text);
    }
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-qm", "project"]);
    return repo;
  }

  /** Runs an audit whose agents do what `scripts` say for each task. */
  async function run(repo: string, paths: string[], scripts: Record<string, object>) {
    const measured: Measured[] = [];
    const events: { thread: string; type: string; ok?: boolean; text?: string }[] = [];
    let plan: Plan | undefined;
    const result = await audit({
      ...{ cwd: repo, paths, limits: { timeoutMs: 10_000 } },
      agents: {
        claude: { adapter: claudeCodeAdapter(FAKE_AGENT) },
        codex: { adapter: codexAdapter(FAKE_AGENT) },
      },
      approve: async (submitted) => {
        plan = structuredClone(submitted);
        for (const task of submitted.tasks) {
          const emit = [task.agent === "claude" ? claudeResult() : codexTurn];
          task.done_when = "";
          task.goal = JSON.stringify({ emit, ...scripts[task.id] });
        }
        return { type: Object.keys(scripts).length > 0 ? "approve" : "cancel" };
      },
      onEvent(thread, event) {
        if (event.type === "measured") measured.push(event);
        else events.push({ thread, ...event });
      },
    });
    const proofs = events.filter(({ type }) => type === "proof");
    return { result, plan, measured, proofs };
  }

  it("accepts only tests and fixes that are proven to do something", async () => {
    const repo = await project();
    const { result, plan, measured, proofs } = await run(repo, ["shop"], {
      security: {
        write: { "shop/files.py": FIXED },
        // The first attempt has no test, and is sent back.
        fix: { write: { "tests/test_security_fixes.py": PROOF } },
      },
      "tests-pricing": {
        write: { "tests/test_pricing_gaps.py": USELESS_TEST },
        fix: { write: { "tests/test_pricing_gaps.py": GOOD_TEST } },
      },
      "tests-files": {
        // Changing the code would also make the tests notice more, but is not allowed.
        write: { "shop/files.py": "def archive(name):\n    return 0\n" },
      },
    });
    expect(result.error).toBeUndefined();
    expect(plan?.tasks.map(({ id }) => id).sort()).toEqual([
      ...["security", "tests-files", "tests-pricing"],
    ]);
    const of = (id: string) => proofs.filter(({ thread }) => thread === id);
    expect(of("security").map(({ ok, text }) => [ok, text])).toEqual([
      [false, "There is no test that shows what the fix is for."],
      [true, "1 of 1 finding solved, and the new tests fail on the old code."],
    ]);
    expect(of("tests-pricing").map(({ ok }) => ok)).toEqual([false, true]);
    expect(of("tests-files")[0]?.text).toContain("may only add tests");
    const statuses = result.merge?.verdicts.map(({ id, status }) => [id, status]);
    expect(Object.fromEntries(statuses ?? [])).toEqual({
      ...{ security: "merged", "tests-pricing": "merged", "tests-files": "rejected" },
    });

    const [before, after] = measured;
    expect(after?.when).toBe("after");
    expect(after?.mutants.killed).toBeGreaterThan(before?.mutants.killed ?? 0);
    expect(result.text).toContain("Serious findings by Bandit went from 1 to 0");
    // Nothing of this is in the user's project.
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    const log = await readFile(result.logFile, "utf8");
    expect(log).toContain('"type":"measured"');
  });

  it("measures code that no test reaches, and starts nothing without a yes", async () => {
    const repo = await project();
    const { result, measured } = await run(repo, ["shop/files.py"], {});
    expect(result.cancelled).toBe(true);
    expect(measured).toHaveLength(1);
    const [{ mutants, coverage }] = measured as [Measured];
    expect(mutants.killed).toBe(0);
    expect(mutants.survivors.every(({ reached }) => !reached)).toBe(true);
    expect(coverage).toEqual([{ file: "shop/files.py", lines: 3, covered: 0, missing: [1, 4, 5] }]);
  });

  it("explains why it cannot measure", async () => {
    const failing = "def test_no():\n    assert False\n";
    const repo = await project({ "tests/test_no.py": failing });
    expect((await run(repo, ["shop"], {})).result.error).toContain("The tests do not pass");
    expect((await run(repo, ["tests"], {})).result.error).toContain("no committed Python code");
    expect((await run(repo, ["../x"], {})).result.error).toContain("not a plain path");
  });
});
