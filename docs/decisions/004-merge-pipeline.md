# 004: From two finished agents to one branch that works

After the agents finish, each change is checked, reviewed by the other vendor's agent, and merged one
at a time onto a branch of its own. You decide whether that branch goes into yours.

## Doubt means not merged

A change is merged only if the check passed on that exact commit and a review arrived without a
blocking finding. A reviewer that crashes, says nothing or cannot sign in has not approved. Work that
is left out keeps its branch and patch, and the report says why.

A change goes back to its author twice at most. Agents that cannot solve something in two attempts
seldom do in five, and each attempt costs money.

## What was checked is what gets merged

Every state is saved as a commit that is never edited: git builds it from the files directly, whatever
the agent did with its branch. The check and the reviewer each get a separate, clean checkout of that
commit. So a change cannot pass because of a file the agent forgot to mention, and what a test run
leaves behind does not end up in the change.

## The check is read from the base commit

`dichestra.json` is taken from the commit all agents started from. An agent that edits it on its branch
does not change how it is judged.

The check also runs once on the base commit, before any agent starts. If it fails there, a later failure
would say nothing about the agents' work, so the run stops while it is still free.

## The other vendor reviews

A model tends to miss in review what it missed while writing. A different one has at least partly
different blind spots. It delivers findings through a tool, so they arrive as checked data with a
severity, a place and evidence. The author may answer that a finding is wrong, and the next review
sees that answer.

Two models agreeing is still weak evidence, because they learned from much of the same material. That is
why the check runs first and a review cannot overrule it.

## One at a time

Two changes can each be right and still not work together. Merging them singly, with the check after
each, shows which one caused a failure. The cost is that this part does not run in parallel.

A conflict, or a check that fails only after merging, goes to an agent that did not write that change.
Its result is new code, so it goes through the check and a review again. A clean merge of reviewed work
only needs the check.

## Containers hold the checks, not the agents

The check runs code that agents wrote and nobody has read yet, so by default it needs a container. It
gets one checkout, no network, no capabilities and limited memory. Only `setup` has network access, to
install dependencies. The checkout's `.git` file is read-only: git on your machine trusts it, so a test
that could rewrite it could run commands outside the container.

The agents themselves stay on your machine, in the sandboxes their vendors provide. In a container they
would need your logins, and on macOS Claude Code keeps its login in the keychain, which a container
cannot reach. Copying logins into the place that runs untrusted code would trade a small risk for a
larger one. Each agent does get a port of its own, in `PORT`.

Running the check directly on your machine is possible, but has to be asked for with `"runOnHost": true`.

## Your branch changes only after a clear yes

`--yes` starts the agents without asking. It does not cover the merge, which is the one step that
touches your branch.

## Known gaps

- The check command is fixed, but a script it calls is not. An agent could empty the `test` script in
  `package.json`. The reviewer is told to look for that, and you see the final diff.
- Tests that call git fail in the container, because the repository itself is not mounted.
- Tests that need a database need one that runs inside the image.
- Agents cannot use the shared memory while they fix or review.
- With `--both`, nothing is merged. Choosing between two answers needs a judge, which is phase 11.
