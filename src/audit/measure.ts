import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type CheckConfig, runStep } from "../pipeline/checks.js";
import { STATE_DIR } from "../worktree.js";

/** Git ignores this folder, so it stays when a checkout shows another commit. */
const FOLDER = `${STATE_DIR}/audit`;
const SCRIPT = fileURLToPath(new URL("./measure.py", import.meta.url));

/** Pinned, because the script uses parts of mutmut that are not meant for others. */
const TOOLS = "mutmut==3.10.0 coverage==7.18.0 bandit==1.9.4";

/** Tests run once for each changed version of the code, so this decides how long it takes. */
const MAX_MUTANTS = 300;
const MINUTES = 30;

export interface FileCoverage {
  file: string;
  lines: number;
  covered: number;
  /** The numbers of the lines that no test runs. */
  missing: number[];
}

/** A changed version of the code for which all tests still pass. */
export interface Survivor {
  name: string;
  file: string;
  line: number | null;
  /** Whether any test runs this code at all. */
  reached: boolean;
  diff: string;
}

export interface Mutants {
  /** How many changes are possible. If there are too many, only some are tested. */
  total: number;
  tested: number;
  killed: number;
  /** Neither caught nor missed, such as when mutmut could not tell. */
  unclear: number;
  survivors: Survivor[];
}

export interface UnsafeCode {
  /** Bandit's name for the kind of problem, such as B602. */
  rule: string;
  name: string;
  file: string;
  line: number;
  severity: "high" | "medium" | "low" | "undefined";
  confidence: "high" | "medium" | "low" | "undefined";
  problem: string;
  code: string;
}

export interface Measurement {
  coverage: FileCoverage[];
  mutants: Mutants;
  unsafe: UnsafeCode[];
}

export interface MeasureRequest {
  paths: string[];
  /**
   * Tests only these changes, by name. The names stay the same while the code does. With none,
   * it only looks for unsafe code.
   */
  only?: string[];
}

/** Measures the commit that a checkout shows. Leaves the project's environment ready to use. */
export async function measure(
  config: CheckConfig,
  checkout: string,
  request: MeasureRequest,
  signal?: AbortSignal,
): Promise<Measurement> {
  const folder = path.join(checkout, FOLDER);
  await rm(path.join(folder, "mutants"), { recursive: true, force: true });
  await rm(path.join(folder, "result.json"), { force: true });
  await mkdir(folder, { recursive: true });
  await copyFile(SCRIPT, path.join(folder, "measure.py"));
  await writeFile(
    path.join(folder, "request.json"),
    JSON.stringify({ ...request, limit: MAX_MUTANTS }),
  );

  const setup = [config.setup, INSTALL].filter(Boolean).join("\n");
  const installed = await runStep(config, setup, { checkout, network: true, signal });
  if (!installed.ok) throw new Error(`Could not set up the project:\n${installed.output}`);
  const patient = { ...config, timeoutMinutes: Math.max(config.timeoutMinutes, MINUTES) };
  const command = `"$(cat ${FOLDER}/python)" ${FOLDER}/measure.py`;
  const measured = await runStep(patient, command, { checkout, network: false, signal });

  const text = await readFile(path.join(folder, "result.json"), "utf8").catch(() => undefined);
  if (text === undefined) throw new Error(`Measuring failed:\n${measured.output}`);
  const result = JSON.parse(text) as Measurement | { problem: string };
  if ("problem" in result) throw new Error(result.problem);
  return result;
}

/**
 * The tools have to live next to the project's own packages, because they run its tests. The
 * checkout is thrown away afterwards, so nothing of this stays in the project.
 */
const INSTALL = `set -e
python=
for folder in .venv venv; do
  if [ -x "$folder/bin/python" ]; then python="$folder/bin/python"; break; fi
done
if [ -z "$python" ]; then
  python=${FOLDER}/venv/bin/python
  [ -x "$python" ] || python3 -m venv --system-site-packages ${FOLDER}/venv
fi
"$python" -m pip --version >/dev/null 2>&1 || "$python" -m ensurepip >/dev/null
"$python" -m pip install --quiet --disable-pip-version-check pytest ${TOOLS}
echo "$python" > ${FOLDER}/python`;
