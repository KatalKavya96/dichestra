# Dichestra

Dichestra runs coding agents from different vendors as one team on one repository.

**Status: all 11 phases are built, but it has not been used with real accounts yet.** You give a goal, a
coordinator model splits it into tasks, and once you approve the plan, Claude Code and Codex work on them
side by side. Each has its own git worktree, and they share a task board, facts and messages. Finished
work is checked, reviewed by someone else and merged onto a branch of its own. You decide whether it goes
into yours.

![The chat with a plan and two tasks in review, next to one agent's events and the usage so far. Sample data.](docs/interface.png)

## Try it

You need Node 22.12 or newer, git 2.38 or newer, pnpm, and both CLIs installed and signed in (`claude` and
`codex`). Your Claude and ChatGPT plans are enough. No API key is needed. To run your project's tests in a
container, you also need Docker.

```sh
pnpm install
pnpm build
npm link            # puts `dichestra` on your PATH

cd ~/some/project   # any git repository with at least one commit
dichestra ui        # prints a link to open in your browser
```

Describe what should change. The coordinator reads the repository and shows you a plan. Nothing starts
until you approve it, and nothing reaches your branch until you merge the result.

The link contains a secret that gives full control, so do not share it. It works only on your own
machine and changes with every start.

The same works in the terminal, without a browser:

```sh
dichestra goal "Validate input on the signup route, and test it"
```

### Arrange the panels

"Panels" at the top right has layouts for different moments, such as "Watch the agents", which shows the
task board and what each agent is doing. Panels can also be dragged, split, resized and closed. F6 goes
to the next panel, and Delete closes the one whose tab has the focus.

![The task board above the panels of six agents at work. Sample data.](docs/watch.png)

### Look back at a run

"Trace" below a goal shows every step of it: when it started, how long it took, and what went in and
out. "Replay from the start" plays the run back in all panels. That uses only the log, so it costs
nothing.

![A trace: two tasks with their tools, checks and review on a time axis, and the output of a failed test run. Sample data.](docs/trace.png)

### See what is left of your plans

"Accounts" in the "Panels" menu has a tab for each vendor in use, with that vendor's own numbers: how
much of your Claude or ChatGPT plan is used, or what is left of your DeepSeek balance. For what your
organization spent on the Anthropic or OpenAI API, set `ANTHROPIC_ADMIN_KEY` or `OPENAI_ADMIN_KEY`.
Agents never get these keys.

### Tell it how to check your project

Commit a `dichestra.json` to the project:

```json
{ "setup": "npm ci", "check": "npm test", "image": "node:22" }
```

`check` decides whether a change is good. It runs in a Docker container without network access. `setup`
runs before it, with network access, and has to install into the project folder. Both have
`timeoutMinutes` to finish, 10 by default. To run them directly on your machine instead of in a
container, replace `image` with `"runOnHost": true`.

Without this file, changes are only reviewed, not tested.

### Find out what your tests miss

For Python projects with pytest:

```sh
dichestra audit src/payments
```

This changes your code in small ways, one at a time, such as `>=` to `>`, and runs the tests on each
version. If they still pass, they would also miss that mistake if someone made it. It also counts which
lines the tests run, and looks for unsafe code with [Bandit](https://bandit.readthedocs.io). Measuring
uses no model and costs nothing.

You then see a plan with a task for each of the biggest gaps. Work is only accepted with proof: new tests
have to catch a mistake that the old ones missed, and the tests for a security fix have to fail on the old
code. At the end everything is measured again. "Audit" in the "Panels" menu does the same in the browser.

![The "Audit" panel lists the changes that the tests of a small sample project miss, next to the plan.](docs/audit.png)

The project needs a `dichestra.json` as described above. Its `setup` should install into `.venv`, where the
audit then adds its own tools. Your checkout stays as it is. For example:

```json
{
  "setup": "python -m venv .venv && .venv/bin/pip install -e . pytest",
  "check": ".venv/bin/pytest",
  "image": "python:3.13"
}
```

### Find out which agent, model or team is best for your project

Public benchmarks use other people's code. This uses yours: pick commits from your history that changed
code and tests, and let several line-ups solve the same problems again.

```sh
dichestra eval add <commit> <commit>   # writes them to dichestra.evals.json
dichestra eval                         # checks the tasks, asks, and then runs them
```

Each attempt starts from the code just before the commit, in a copy without anything that came later. The
tests of the real commit decide whether it is solved. Without a judge, no model's opinion counts.

Read the prompts in `dichestra.evals.json` before you start, since an agent sees nothing else. There you
can also say who takes part. Without `lineups`, each agent alone is compared with your team:

```json
{
  "budgetUsd": 20,
  "repeat": 2,
  "judge": "deepseek/deepseek-chat",
  "lineups": {
    "claude": { "agents": { "claude": { "model": "opus" } } },
    "codex": { "agents": { "codex": { "model": "gpt-5" } } },
    "team": {
      "planner": "anthropic/claude-opus-5-6",
      "agents": { "claude": {}, "codex": { "model": "gpt-5" } }
    }
  },
  "tasks": []
}
```

![Three line-ups on six tasks, with what each solved, its cost and its time. Sample data.](docs/evals.png)

The money is split equally between all attempts. The optional judge compares only work that passes, and
sees each pair in both orders. The result also says when a difference can be luck, which with few tasks
is almost always the case. What each agent alone solved is shown to the coordinator the next time it
hands out tasks. "Evals" in the "Panels" menu does the same in the browser.

### Ask what someone else would have done

```sh
dichestra replay --coordinator deepseek/deepseek-chat   # another plan for the last goal
dichestra replay <run> --reviewer codex                 # another review of the same changes
```

Both show the old answer next to the new one, and change nothing in your project.

### Split the work yourself

This needs no coordinator:

```sh
dichestra run --claude "Add input validation to the signup route" \
              --codex  "Write tests for the signup route"
```

While they work, the agents can share facts and message each other. Facts are kept for later runs:

```sh
dichestra facts            # the newest facts
dichestra facts signup     # facts that mention signup
```

To compare two independent answers, give both agents the same task with `--both "<task>"`. They
do not share memory in that mode, and nothing is merged. See
`dichestra --help` for time limits, models and the base commit.

The agents use your own accounts, so a run costs whatever that work normally costs you.

### Choose who does what

The "Models" panel shows three roles. Drag a model or an agent onto one, or use the buttons:

- **Plans:** the coordinator's model. By default it is reached through Claude Code and your sign-in there.
  If `ANTHROPIC_API_KEY` is set, the default is `anthropic/claude-opus-5-6` with that key, which Anthropic
  only offers to organizations with 30-day data retention.
- **Builds:** Claude Code and Codex, each with a model of your choice, or switched off.
- **Reviews:** the agents review each other, or one agent or model reviews everything.

![The "Models" panel next to a finished goal that a third model reviewed. Sample data.](docs/models.png)

A model first gets a tiny task, to see that it can call tools. Your choice is saved for the project and
used by all commands. `--coordinator`, `--reviewer`, `--claude-model` and `--codex-model` change it for
one run.

### Plan with your subscription

A model's name says how it is reached:

| Name                         | What is used                                                  |
| ---------------------------- | ------------------------------------------------------------- |
| `claude`, `codex`            | your sign-in there, with the model that the agent builds with |
| `claude/opus`, `codex/gpt-5` | your sign-in there, with this model                           |
| `anthropic/claude-opus-5-6`  | your API key                                                  |

These names work for `--coordinator` and `--backup`, and those with a slash also for `--reviewer` and as
the judge of an eval. For example, `--coordinator claude/opus --backup codex` plans with Claude, and
continues with Codex if that plan is used up.

Planning then counts toward the limits of your plan, like the agents' work does. Dichestra starts the
vendor's own program and never sees your sign-in. This is meant for your own work with your own accounts.
For a service that others use, vendors want API keys.

### Set a budget

"Budget" in the "Models" panel, or `--budget 5`, is the most that one goal may cost in dollars. Money is
set aside before each step, so agents that work at the same time cannot spend the same dollar. Work that
reaches its share stops, and what it did until then is kept as a patch.

![Half of a budget of five dollars is spent or set aside. One task moved from Codex to Claude Code. Sample data.](docs/budget.png)

Everything is counted at the vendors' list prices for their APIs. If you use a subscription, that is not
your bill, but it still limits how much work is done. A model whose price is not known has to be added to
`~/.config/dichestra/prices.json`, in dollars for a million tokens:

```json
{ "openrouter/some/model": { "input": 0.5, "output": 2 } }
```

Codex does not say what it costs. With a budget, choose a model for it.

### Use a cheaper model for easy tasks

Give an agent a second model under "Easy tasks", or with `--claude-easy-model` and `--codex-easy-model`.
The plan then shows which tasks are easy. If the check or the review finds a problem, the usual model
corrects it.

### Keep going when something fails

If an agent fails, for example because its plan is used up, the other one continues in the same checkout.
For the coordinator's model, choose who "Takes over", or use `--backup`. It gets the conversation so far.

### Add your keys

Only models that are not reached through a sign-in need one.

| Provider     | Key                  |
| ------------ | -------------------- |
| `anthropic`  | `ANTHROPIC_API_KEY`  |
| `openai`     | `OPENAI_API_KEY`     |
| `deepseek`   | `DEEPSEEK_API_KEY`   |
| `xai`        | `XAI_API_KEY`        |
| `qwen`       | `DASHSCOPE_API_KEY`  |
| `openrouter` | `OPENROUTER_API_KEY` |

**If you use Claude Code with a subscription, set `DICHESTRA_ANTHROPIC_API_KEY` instead of
`ANTHROPIC_API_KEY`.** Claude Code prefers an `ANTHROPIC_API_KEY` it finds, and would bill its work to
that key. `DICHESTRA_` works in front of every name in the table, and the agents never get such a key.

### Add a provider

Most other vendors, and programs such as Ollama that run models on your own machine, copy OpenAI's
protocol. "Add a provider" at the end of the "Models" panel needs only a name, an address and the name
of the environment variable with the key. The key itself is not saved. Your providers are kept in
`~/.config/dichestra/providers.json` and work in all your projects.

## What a run leaves behind

Everything is under `.dichestra/` in the target repository, which git is told to ignore:

| Path                       | Contents                                            |
| -------------------------- | --------------------------------------------------- |
| `memory.db`                | What the project remembers, across runs             |
| `layout.json`              | How you arranged the panels in the browser          |
| `team.json`                | Who plans, builds and reviews in this project       |
| `skills.json`              | How many eval tasks each agent solved               |
| `runs/<run>/events.jsonl`  | Every event from every agent, in order              |
| `runs/<run>/<agent>.patch` | Everything that agent changed since the base commit |
| `wt/<run>/<agent>/`        | The agent's checkout, on branch `dx/<run>/<agent>`  |

Merged work is on the branch `dx/<run>/integration`, with one commit per task. Your own branch changes
only if you say yes at the end. To take the first version of one agent's work instead, run
`git apply .dichestra/runs/<run>/<agent>.patch`. To clean up, run
`git worktree remove --force <path>` and `git branch -D <branch>`.

## Limits to know about

- **Checks run in a container, agents do not.** Agents work on your machine, in their vendor's own
  sandbox. Each gets its own port in `PORT`, but they can still fight over a local database.
- **An agent could weaken your tests.** The check command cannot be changed by an agent, but the tests
  it runs can. The reviewer is told to look for that. Look at the final diff yourself too.
- **An audit tries at most 300 changes.** In larger code they are spread evenly, so name a smaller folder
  for a full picture. It has 30 minutes, and code outside of functions is not changed.
- **100% is not the goal of an audit.** Some changes make no difference to anyone, and no test can catch
  them.
- **An eval cannot hide the internet.** If your project is public, an agent could look up the real solution
  there. The model may also know it from its training.
- **Each eval attempt starts from nothing.** It runs `setup` again, so it takes a while.
- **Reviews cost tokens.** Each change is reviewed at least once, and again after every fix.
- **A finished agent cannot be reached.** If a teammate writes too late, the report says how many
  messages went unread.
- **Secret redaction is a safety net.** The log, the shared memory and what the coordinator reads are
  filtered for common key formats. Unusual secrets get through, and patches are not filtered.
- **Path ownership is reported, not enforced.** An agent can still change a file outside its task.
- **Permissions differ by vendor.** Claude Code runs with `acceptEdits`: it can edit files, but
  shell commands need to be allowed in your Claude settings. Codex runs in its
  `workspace-write` sandbox.
- **Only Claude Code has a turn limit.** For Codex, only the time limit applies.
- **A budget can be passed by a part of one call.** Agents notice their limit only after the call that
  reaches it. Some money is kept back for that, but a very long call can need more.
- **Cost is Claude Code's own estimate.** On a subscription it is not what you are billed.
  Codex reports tokens but no cost.
- macOS and Linux only. Stopping an agent relies on POSIX process groups.

## How it works

```
cli.ts ─┬─ coordinator/     reads the repository, plans, starts the run, sums up
        │    └─ models/     Anthropic and OpenAI-compatible APIs
        ├─ audit/           measures tests, plans from the numbers, demands proof
        ├─ eval/            tasks from history, sandboxes, scores, judge
        ├─ replay.ts        the same plan or review by someone else
        ├─ web/             serves the interface in ui/ and streams the log to it
        ├─ budget/          sets money aside, prices, limits for agents and models
        ├─ team/            who has which role, and the providers you added
        ├─ usage/           asks each vendor about your account
        ├─ pipeline/        checks in containers, reviews, one-at-a-time merges
        └─ run.ts ─┬─ worktree.ts         one worktree per agent, same base commit
                   ├─ event-log.ts        append-only record of the run
                   ├─ memory/             shared memory: SQLite store, MCP server, briefing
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

The landing page is in `site/`. `pnpm site` shows it while you work on it, and `pnpm site:build` writes it to
`dist-site/`, as plain files for any web host. After a change to the channels or the engraved text of its
block, run `pnpm site:carve`.

The browser tests use an installed Chrome, or the one in `CHROME_PATH`. Without either they are skipped,
and so are the container tests without Docker.
