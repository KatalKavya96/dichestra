# 006: Looking back at a run, and at your accounts

## A replay is the same page with fewer entries

The page already works out what to show from the log. To show an earlier moment, it applies the entries
up to that moment and stops. So a replay needs no recording of its own, calls no model and runs no
tool, and it cannot differ from what the log says.

Every panel follows it, because they all draw from the same state. The present is kept next to it, and
new events still arrive there. During a replay nothing can be approved, merged or started.

Going forward applies only the new entries. Going back starts from the first one. That sounds wasteful,
but with 12,000 entries, dragging the slider still gave a steady 60 frames per second in headless
Chromium. If logs grew a hundred times larger, saved states in between would be the next step.

This answers "what happened?". Running from the middle again with another model answers "what if?". It
costs money and gives a different result each time. It comes with the evals in phase 11.

## The log had gaps

The trace shows when each step started, how long it took, and what went in and out. For that the log
now also has:

- the end and the output of each tool call, matched by the vendor's own id for it,
- the duration of each call to the coordinator's model,
- the coordinator's instructions, and the prompt of each review and fix.

The conversation with the coordinator's model only grows. Its instructions and the entries after them
are therefore everything the model saw, without saving the whole conversation for each call.

Runs from before this change still open. Their tools show when they started, but not for how long.

The browser gets the entries without prompts and outputs, and loads one in full when you open it.

## Waiting for you is drawn shorter

You may approve a plan after lunch. On a true time axis that hour would squeeze two minutes of work into
a few pixels. The wait gets at most 8 percent of the time in which something happened. Its real length
is written next to it.

## One tab per vendor, and no total

"Usage" is what this goal used, measured by us. "Accounts" is what each vendor says about your whole
account, including what you do outside Dichestra. The two never match, so they are never mixed.

| Tab           | Where the numbers come from                            |
| ------------- | ------------------------------------------------------ |
| Claude Code   | the limits it reports in its own output while it works |
| Codex         | `account/rateLimits/read` of `codex app-server`        |
| Anthropic API | the cost report, with `ANTHROPIC_ADMIN_KEY`            |
| OpenAI API    | the cost report, with `OPENAI_ADMIN_KEY`               |
| DeepSeek      | the balance endpoint                                   |
| OpenRouter    | the endpoint for the current key                       |
| xAI, Qwen     | nothing we may use, so only a link                     |

The design document assumed that plan limits cannot be read officially. That has changed: OpenAI
documents the call for Codex, and Anthropic publishes the type of Claude Code's event. Reading several
limits from one event relies on a field that Anthropic's type does not list yet. If it disappears, the
tab shows the one limit that is listed.

We still do not read credential files, scrape web pages or parse text meant for people. Where a number
is missing, the tab says why and links to the vendor's page.

Vendors are asked only when you open their tab, and at most every five minutes. An admin key can manage
a whole organization, so agents never get it, and it is only sent to the vendor's own address.

## Known gaps

- The trace is not exported to tools such as Jaeger or Langfuse. The conventions for such traces are
  still changing.
- The trace shows an agent's tools, but not its separate model calls, because neither agent reports how
  long those take.
