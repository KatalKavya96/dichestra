# 001: How the parallel runner works

## Each agent gets a git worktree, not a clone or a lock

Two agents in one directory break each other's test runs. File locks avoid that by making the
agents take turns, which gives up the parallelism. Worktrees give each agent its own files
while sharing one object store, so they are cheap. All worktrees start from the same commit,
because diffs are only comparable when they share a base.

The cost is that conflicts move to merge time. The run report lists files that more than one
agent changed, so you see likely conflicts before you try to merge.

## We drive the vendors' CLIs, not their SDKs

A CLI that prints JSON lines gives every vendor the same shape: a command, a stream and an exit
code. One piece of code then handles timeouts, killing and logging for all of them, and a new
agent only needs a command and a parser. SDKs would offer more control over each turn, but each
in its own way. Revisit this if we need to interrupt or steer an agent partway through a turn.

## "Input tokens" is defined once

Claude Code reports cached tokens separately from `input_tokens`. Codex counts them inside it.
Copying both fields into one column would make Claude look far cheaper than it is. Here,
`inputTokens` is always the total, cached tokens included, and each adapter converts to that.

## Success needs two signals

A thread is `completed` only if the agent reported a good result **and** exited with code 0.
Either alone can mislead: Claude Code reports `subtype: "success"` when it is not signed in,
with `is_error: true` beside it.

## Agents are killed as a group

Agents start shells, test runners and dev servers. Killing only the agent leaves those running
and holding ports. Each agent leads its own process group, and the whole group is killed when
the agent stops for any reason.

## The log keeps the vendor's original event

Each entry holds our translation and the raw event. If a parser is wrong or a vendor changes
its format, the run can be read again from the log. The log uses sequence numbers for order,
because timestamps can tie.
