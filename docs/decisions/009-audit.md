# 009: An audit that measures, and accepts only proof

## Coverage is shown, but does not decide

Coverage says which lines ran. A test without a single assertion can reach 100%. So the audit uses
mutation testing: it makes a small mistake in the code and looks whether a test fails. Each mistake that
stays unnoticed is a concrete gap, with a line and a diff, and that is also the best task description an
agent can get. Coverage still helps to tell "no test runs this" from "tests run this and do not notice".

## No model plans

The coordinator exists to split a vague goal. Here the tools already return a list, and sorting it by size
is a plan. That costs no tokens and gives the same plan each time. The price is that nobody can discuss
the plan, so an audit offers "Start" and "Cancel" but no "Ask for changes".

## Proof comes before the review

An agent that is asked for tests can write ones that pass and check nothing, and a reviewer can like
them. Both are models, and can share a blind spot. So the tools look first:

- **New tests** have to catch at least one change that the old ones missed, and the task may only change
  tests. Otherwise simplifying the code would also raise the score.
- **A security fix** has to remove a finding, add none, and bring tests. These are then run against the
  old code and have to fail there. `# nosec` comments are ignored.

Work without proof goes back to the agent like a failed check. The review comes after that, for what tools
cannot see, such as a test that confirms a bug.

This can be fooled. A test that fails on the old code only because a new function is missing there also
counts. And tests run in the same process as the tools, so a malicious one could fake the result. The
proof is a guard against careless work, not against an attacker.

## Bandit instead of Semgrep

The design document names Semgrep. It downloads its rules from the network, while measuring runs
without one because it executes the project's code. Bandit has its rules built in and is made for Python.
It finds patterns and does not follow data through the program, so it is often wrong in both directions.
The agent is told so, and may leave a false alarm if it explains why.

## Pinned tools

mutmut has no interface for "test exactly these changes and give me the results", so `measure.py` uses its
internals. They can change in any release. The versions are therefore pinned, and the tests run the real
tools instead of imitations. If a
project has its own settings for mutmut, they apply, except for which files to change.

## Limits

Tests run once for each change, which is slow. An audit tries at most 300, spread evenly over the code,
and says so when it left some out. Then the score is an estimate.
