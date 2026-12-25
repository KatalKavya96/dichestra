"""Measures how good a project's tests are, and looks for unsafe code.

Runs inside the checkout it measures, with the project's own Python. Reads request.json next
to this file and writes result.json. Nothing here is a matter of opinion: coverage.py says
which lines ran, mutmut whether a test notices when the code changes, and Bandit which known
unsafe patterns there are.
"""

import contextlib
import io
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUTPUT_TAIL = 4_000


class Problem(Exception):
    """Something the user has to know, because without it there is no result."""


def python(*args):
    return subprocess.run(
        [sys.executable, "-m", *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    )


def in_targets(file, paths):
    path = Path(file)
    return any(path == Path(target) or path.is_relative_to(target) for target in paths)


def is_test(file):
    path = Path(file)
    return (
        path.name.startswith("test_")
        or path.stem.endswith("_test")
        or path.name == "conftest.py"
        or not {"test", "tests"}.isdisjoint(path.parts[:-1])
    )


def measure_coverage(paths):
    data = f"--data-file={HERE / 'coverage'}"
    folders = {str(Path(p).parent) if p.endswith(".py") else p for p in paths}
    source = f"--source={','.join(sorted(folders))}"
    tests = python("coverage", "run", data, source, "-m", "pytest", "-q", "-x")
    if tests.returncode != 0:
        raise Problem(f"The tests do not pass with pytest:\n{tests.stdout[-OUTPUT_TAIL:]}")
    report = HERE / "coverage.json"
    made = python("coverage", "json", data, "--ignore-errors", "-o", str(report))
    if made.returncode != 0:
        raise Problem(f"coverage.py has no result:\n{made.stdout[-OUTPUT_TAIL:]}")
    files = json.loads(report.read_text())["files"]
    return [
        {
            "file": file,
            "lines": entry["summary"]["num_statements"],
            "covered": entry["summary"]["covered_lines"],
            "missing": entry["missing_lines"],
            "reached": any(
                name and function["summary"]["covered_lines"] > 0
                for name, function in entry.get("functions", {}).items()
            ),
        }
        for file, entry in sorted(files.items())
        if in_targets(file, paths) and not is_test(file) and entry["summary"]["num_statements"] > 0
    ]


def measure_mutants(paths, only, limit, reached):
    from mutmut import configuration

    # The project's own settings stay, except for what this audit is about.
    theirs = configuration._config_reader()
    patterns = [target if target.endswith(".py") else f"{target}/*" for target in paths]
    if "." in paths:
        patterns = ["*"]
    ours = {"only_mutate": patterns, "mutants_dir": str(HERE.relative_to(Path.cwd()) / "mutants")}
    if not theirs("source_paths", []) and not theirs("paths_to_mutate", []):
        ours["source_paths"] = source_roots(paths)
    configuration._config_reader = lambda: lambda key, default: ours.get(key, theirs(key, default))

    # Only now, because the rest of mutmut reads the settings as soon as it is imported.
    from mutmut import __main__ as mutmut
    from mutmut.mutation.diff_apply import get_diff_for_mutant
    from mutmut.stats import status_by_exit_code

    total = 0
    collect = mutmut.collect_source_file_mutation_data

    def sample(*, mutant_names):
        nonlocal total
        mutants, by_path = collect(mutant_names=mutant_names)
        mutants = [entry for entry in mutants if not is_test(entry[0].path)]
        total = len(mutants)
        if total > limit:  # evenly spread, and the same ones each time
            mutants = [mutants[i * total // limit] for i in range(limit)]
        chosen.extend((data, name) for data, name, _ in mutants)
        return mutants, by_path

    chosen = []
    mutmut.collect_source_file_mutation_data = sample

    said = io.StringIO()
    try:
        with contextlib.redirect_stdout(said):
            if reached:
                mutmut._run(tuple(only or ()), None)
            else:
                # It gives up when no test gets to the code. That is a result, not a problem.
                generate(mutmut)
                sample(mutant_names=())
    except SystemExit:
        raise Problem(f"mutmut could not run the tests:\n{said.getvalue()[-OUTPUT_TAIL:]}") from None

    result = {"total": total, "tested": len(chosen), "killed": 0, "unclear": 0, "survivors": []}
    for data, name in chosen:
        status = status_by_exit_code[data.exit_code_by_key[name]] if reached else "no tests"
        if status in ("killed", "timeout", "segfault", "caught by type check"):
            result["killed"] += 1
        elif status in ("survived", "no tests"):
            span = data.source_span_by_key.get(name)
            result["survivors"].append(
                {
                    "name": name,
                    "file": str(data.path),
                    "line": span.start_line if span else None,
                    "reached": status == "survived",
                    "diff": get_diff_for_mutant(name, path=data.path),
                }
            )
        else:
            result["unclear"] += 1
    return result


def generate(mutmut):
    Path(mutmut.get_mutants_dir()).mkdir(parents=True, exist_ok=True)
    mutmut.copy_src_dir()
    mutmut.copy_also_copy_files()
    mutmut.setup_source_paths()
    mutmut.create_mutants(1)


def source_roots(paths):
    """The folders that imports start from: the first one above a file that is not a package."""
    roots = set()
    for target in map(Path, paths):
        root = target.parent if target.suffix == ".py" else target
        while (root / "__init__.py").exists() and root != Path("."):
            root = root.parent
        # Copying the whole project would include its environment.
        roots.add(str(root) if root != Path(".") else target.parts[0])
    return sorted(roots)


def find_unsafe_code(paths):
    # A comment that silences a finding does not make the code safe.
    scan = python("bandit", "-r", *paths, "-f", "json", "-q", "--ignore-nosec")
    start = scan.stdout.find("{")
    if start < 0:
        raise Problem(f"Bandit has no result:\n{scan.stdout[-OUTPUT_TAIL:]}")
    found, _ = json.JSONDecoder().raw_decode(scan.stdout[start:])
    return [
        {
            "rule": issue["test_id"],
            "name": issue["test_name"],
            "file": str(Path(issue["filename"])),
            "line": issue["line_number"],
            "severity": issue["issue_severity"].lower(),
            "confidence": issue["issue_confidence"].lower(),
            "problem": issue["issue_text"],
            "code": Path(issue["filename"]).read_text().splitlines()[issue["line_number"] - 1].strip(),
        }
        for issue in found["results"]
        if not is_test(issue["filename"])
    ]


def main():
    request = json.loads((HERE / "request.json").read_text())
    paths = request["paths"]
    try:
        unsafe = find_unsafe_code(paths)
        if request.get("only") == []:  # only the search for unsafe code is wanted
            nothing = {"total": 0, "tested": 0, "killed": 0, "unclear": 0, "survivors": []}
            (HERE / "result.json").write_text(
                json.dumps({"coverage": [], "mutants": nothing, "unsafe": unsafe})
            )
            return
        coverage = measure_coverage(paths)
        reached = any(entry.pop("reached") for entry in coverage)
        mutants = measure_mutants(paths, request.get("only"), request["limit"], reached)
        result = {"coverage": coverage, "mutants": mutants, "unsafe": unsafe}
    except Problem as problem:
        result = {"problem": str(problem)}
    (HERE / "result.json").write_text(json.dumps(result))


if __name__ == "__main__":
    main()
