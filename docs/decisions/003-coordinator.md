# 003: A coordinator that plans, and people who approve

`dichestra goal "<goal>"` gives one goal to a coordinator model. It reads the repository, submits a
plan, waits for your approval, starts the agents and sums up the result.

## The plan is a tool call

The model works in a loop: it asks for tools, we run them, and it continues with the results.
Submitting a plan is one more tool, so the plan arrives as checked data instead of prose we would
have to parse. When the checks fail, or you ask for a change, the reason goes back as the tool's
result and the model corrects itself.

Some models cannot be forced to call a given tool, so a reply in plain text is a valid outcome. It
is how the coordinator answers a question or says that a goal is unclear.

## You approve before anything starts

Up to that point a run costs one model's reading. After it, several agents spend money and write
code. That makes it the cheapest moment to catch a misunderstanding. Without a terminal there is
nobody to ask, so the command refuses to run unless `--yes` is given.

## Each path has one owner

Every task lists the files and directories it may change, and a plan where two tasks claim the same
path is refused. Paths are plain prefixes. Whether two globs can match the same file is hard to
decide, while for prefixes it is a comparison.

Ownership is checked again after the run, against what each agent really changed. A violation is
reported, not blocked: an agent sometimes has a good reason, and the review and you decide what gets merged.

## Tasks do not depend on each other yet

All agents start from the same commit, so a task that needs another's code would not find it. As long
as no task can wait for another's merged work, the coordinator must split the goal where
the parts meet at an interface, and write that interface into both tasks. If a goal does not divide
that way, one task is the right plan.

## The conversation is only ever added to

- Vendors cache the unchanged start of a conversation and charge much less for it. Editing an early
  message throws that away for everything after it.
- Current Claude models sign their thinking and refuse a conversation that was edited behind it.

So nothing is trimmed later. What enters is limited instead: files are read in parts, and all reading
together has a budget. The loop also stops after a fixed number of steps.

## The coordinator reads commits, not your disk

Its tools read files from the base commit through git. It therefore sees exactly what the agents will
start from, and cannot see an untracked `.env` or follow a link out of the repository.

## Two protocols cover many vendors

Most vendors offer an API in OpenAI's format, so a new one is a line of data: an address and the name
of its key. Anthropic has its own adapter, because its format carries signed thinking and caching that
the other cannot express. Each adapter keeps the vendor's original message next to our own version, and
sends the original back.

A vendor's key is only sent to that vendor. With `--coordinator-url`, only `DICHESTRA_API_KEY` is used.

## Secrets are removed where text is stored or sent on

The event log, shared memory and everything the coordinator reads pass through a filter for known key
formats and for values next to names such as `password`.

This limits accidents. It is not a security boundary, because a secret without a known shape gets
through. The agents themselves read their checkout directly, and patches are left as they are, since
changing them would corrupt the code.

## Known gaps

- The coordinator plans once. It cannot react while agents work, or start a second round.
- A model that ignores ownership is only reported.
- Coordinator cost is shown in tokens, not money. Prices and budgets come in phase 10.
