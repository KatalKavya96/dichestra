# Dichestra

Dichestra runs coding agents from different vendors as one team on one repository.

**Status: phase 1 of 11.** Claude Code and Codex run side by side, each in its own git
worktree, and you get back a patch, token usage and an event log for each. They cannot talk
to each other yet, and nothing is merged for you. Shared memory comes in phase 2.

## Try it

You need Node 22.12 or newer, git, pnpm, and both CLIs installed and signed in (`claude` and
`codex`).

```sh
pnpm install
pnpm build
npm link            # puts `dichestra` on your PATH

cd ~/some/project   # any git repository with at least one commit
dichestra run --claude "Add input validation to the signup route" \
              --codex  "Write tests for the signup route"
```

Give both agents the same task, to compare their answers, with `--both "<task>"`. See
`dichestra --help` for time limits, models and the base commit.

The agents use your own accounts, so a run costs whatever that work normally costs you.

## What a run leaves behind

Everything is under `.dichestra/` in the target repository, which git is told to ignore:

| Path                       | Contents                                            |
| -------------------------- | --------------------------------------------------- |
| `runs/<run>/events.jsonl`  | Every event from every agent, in order              |
| `runs/<run>/<agent>.patch` | Everything that agent changed since the base commit |
| `wt/<run>/<agent>/`        | The agent's checkout, on branch `dx/<run>/<agent>`  |

Your own checkout and branches are never written to. To take an agent's work, run
`git apply .dichestra/runs/<run>/<agent>.patch`. To clean up, run
`git worktree remove --force <path>` and `git branch -D <branch>`.

## Limits to know about

- **A worktree isolates files, not the machine.** Two agents can still fight over a port or a
  local database. Per-agent runtimes come in phase 4.
- **Permissions differ by vendor.** Claude Code runs with `acceptEdits`: it can edit files, but
  shell commands need to be allowed in your Claude settings. Codex runs in its
  `workspace-write` sandbox.
- **Only Claude Code has a turn limit.** For Codex, only the time limit applies.
- **Cost is Claude Code's own estimate.** On a subscription it is not what you are billed.
  Codex reports tokens but no cost.
- macOS and Linux only. Stopping an agent relies on POSIX process groups.

## How it works

```
cli.ts ── run.ts ─┬─ worktree.ts         one worktree per agent, same base commit
                  ├─ event-log.ts        append-only record of the run
                  └─ agents/process.ts   start, stream, time out, kill
                       ├─ claude-code.ts   vendor command and events
                       └─ codex.ts
```

The reasons behind the main choices are in [docs/decisions](docs/decisions).

## Development

```sh
pnpm test        # builds, then runs the tests against a stand-in agent; no accounts needed
pnpm typecheck
pnpm lint
```
