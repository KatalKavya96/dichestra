# 010: Budgets that hold, and work that survives a failure

## Money is set aside before it is spent

The obvious way is to check before each call whether money is left. That fails as soon as two things run
at once: both look, both see the last dollar, and both spend it. So everyone first sets aside the most
their work can cost (`Budget.hold`), and afterwards replaces that with what it did cost (`settle`). Banks
do the same when a hotel blocks an amount on your card.

Checking and setting aside is one step without an `await` in it. Node runs such a step to its end before
anything else, so no lock is needed. With several processes or servers it would take a transaction in a
shared database instead.

## Two kinds of limit

- **A model that we call ourselves** gets a maximum answer length with each request. The question is
  counted at two bytes for a token, which is more tokens than it has. So the worst case is known before the call.
- **An agent** makes its own calls, which we cannot see until they are over. Its own program has to stop
  it: `--max-budget-usd` in Claude Code, `features.rollout_budget` in Codex. Both notice only after the call
  that crosses the line, so they are told 85% of the amount that was set aside.

Agents that start together share 70%. The rest is for reviews, fixes and the summary. What an agent does
not use goes back.

## A budget without a price is refused

If the price of a model is unknown, a budget cannot work, and a guess would only look like one. So
Dichestra says which price is missing and does not start. Codex does not report costs, and so it needs a
chosen model. The prices come from [LiteLLM's list](https://github.com/BerriAI/litellm) (MIT license) and are
part of the code, so a budget does not depend on a download. `node scripts/update-prices.mjs` renews them.

## The coordinator says what is easy, and checks decide whether it was

A second model could judge each task, but the coordinator has just read the code and knows more. It marks
tasks as easy only if an agent has a model for those. The cheaper model gets one try. If the check or the review
finds a problem, the usual model corrects it. Without that way back, a cheap model that fails several
times would cost more than the expensive one.

## Switching after a failure, not to save money

A new model has to read everything again, and without the discount for cached input. Switching halfway to
a cheaper model can therefore cost more than finishing. So only a failure causes a switch, such as an outage or a plan
that is used up. There is no way back in the same goal.

How the work moves on depends on who did it:

- **A model behind an API** remembers nothing. The whole conversation is sent each time, so another
  model can get it instead. What only the first vendor understands, such as signed reasoning, is left out.
- **An agent** keeps its conversation inside its own program. What can be passed on is its checkout. The
  next agent is told who worked there before, why they stopped, and that their work may be half done.

Reaching the budget is not a failure. Another agent would only spend more.

## Limits

- One very long call of an agent can cost more than the 15% that is kept back. Then the limit is passed
  by a part of that call.
- Codex does not count cached input towards its limit, and calls this feature "under development".
- Amounts are estimates at list prices, and rather too high. A subscription is not billed by them.
- A conversation that is too long for the backup model cannot move to it.
