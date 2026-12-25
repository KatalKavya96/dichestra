# 013: Planning with a sign-in instead of an API key

The agents always worked with the user's subscription, but the coordinator needed an API key. Someone with
a Claude or ChatGPT plan could not use `dichestra goal` without paying a second time.

## The program looks like a model API

Claude Code and Codex have a loop of their own: they call the model, run its tools and go on. The
coordinator has one as well, with the approval, the budget and the log in it. Two loops cannot both be in
charge.

One way out would be a second coordinator for programs, with its own way to approve, log and replay.
Instead, `signed-in.ts` turns the program into a model API. The program gets our tools over MCP. When it
calls one, that call is kept waiting, and our loop is told "the model wants this tool". When the loop has the
result, the waiting call gets its answer. So planning, reviews, the judge, the backup and replay work with a
sign-in, and none of them knows about it.

## It gets no other tools

A coordinator reads only committed files, with secrets taken out. The programs could read the whole disk,
so their own tools are switched off, along with the user's MCP servers and connected apps, and they start in an
empty directory. Codex keeps a few tools that cannot be switched off, and stays in its read-only sandbox.

## Waiting for hours

While the user reads the plan and the agents work, the program waits for one answer. By default Claude Code
gives up on a call after one minute without a response. Both programs let us raise the limit, so it is a day.
If the user's environment moves long calls to the background, Claude Code would even finish without the
answer, so that is switched off too.
The other limit is 15 minutes in which the program neither says nor asks for anything.

When our loop ends for whatever reason, its signal stops the program, so none is left behind.

## What it costs

- The program says what it used only at the end, so there are no numbers per step.
- It asks for one tool at a time, so planning takes longer than with an API that can ask for many.
- With a budget, a quarter of it is set aside for the coordinator, and the program itself keeps to that.
- Codex adds its own instructions in front of ours.

## Why it is allowed

Claude Code's terms do not let developers offer a Claude sign-in in their own product, or send requests
with the plan of their users. They do let people sign in to the unmodified program with their own plan.
Dichestra starts that program on the user's machine, and never reads or stores a sign-in. OpenAI's
documentation says that `codex exec` uses the saved sign-in, and recommends API keys for automation.
Whoever wants to offer Dichestra as a service needs API keys.

## The default

Without `ANTHROPIC_API_KEY`, the coordinator now uses the sign-in in Claude Code. The agents need that one
anyway. A sign-in from `ant auth login` is only used after choosing `anthropic/claude-opus-5-6`.
