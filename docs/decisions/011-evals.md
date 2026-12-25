# 011: Evals on your own history

## Tasks come from commits

A useful task needs a prompt, a starting point and someone who decides. A commit that changed code and
tests has all three: its message, the commit before it, and its tests. The benchmark SWE-bench works like this
too. It costs nobody an evening of writing tasks, and it is the kind of work this project really has.

The weak part is the prompt. Commit messages leave things out, or describe the solution. So the file is
meant to be edited, and `dichestra eval add` says so.

## A task has to prove itself first

The tests must fail before the commit and pass with it. If they pass before, everybody solves the task by
doing nothing. If they fail with the real solution, nobody can. Such tasks are left out before any money
is spent. The same idea is behind the audit: a test that cannot fail tells nothing.

## The solution must not be there

A git worktree shares all commits with its repository, so `git log --all` would show an agent the
solution. Each attempt therefore gets a new repository with only the history up to the starting point,
outside of the project's folder. The tests come in after the agent has stopped, and replace whatever it did to
those files.

What remains: a public project can be found on the internet, and models may have seen it in training.

## Failed is not the same as broken

An agent that is not signed in solves nothing, but that says nothing about how good it is. Such attempts
are counted separately. Reaching the budget or the time limit does count as failed, because everyone gets
the same amount of both.

## Luck

If one line-up solves four tasks of five and another three, that looks like a result and is none. Only tasks
that one solved and the other did not carry information. If both were equally good, each of those would be a coin
toss. The sign test asks how often a coin would land this unevenly. It takes six such tasks, all for the
same side, to get below 5%. Repeating a task gives a better answer about that task, but it does not count
as another one.

With many line-ups, some difference will look unlikely by luck alone. The report does not correct for
that.

## The judge has the last word only where tests have none

If both pass the tests, a model can say which change is better. Known weaknesses are dealt with like this:

- **Order:** it sees each pair twice, swapped. If the answer changes with the order, it is a tie.
- **Names:** it is not told who made what.
- **Length:** the instructions say that longer is not better.
- **Its own kind:** models tend to prefer work like their own. If the judge's vendor also makes one of
  the agents, the report warns about it. A third vendor is better.

Its verdicts are shown next to the results and never change them.

## The coordinator gets the numbers, not a rule

A router that always picks the best agent for a kind of task would need far more tries than anyone pays for.
So the coordinator sees "bug 4 of 5" with a warning about small numbers, and decides. Only agents
that worked alone are counted, because in a team nobody can say whose merit it was. The numbers belong to one
model and are not used for another.

## What can be replayed with another model

A plan can: planning only reads, and it reads a commit, which never changes. A review can as well: the log
has the task and the exact change. The answer to "would another reviewer have caught this?" costs one
review.

An agent's work cannot be continued from the middle by someone else in a fair way. It changed files and
ran commands, and the next step would depend on all of that. Doing the whole task again is what an eval
is for.
