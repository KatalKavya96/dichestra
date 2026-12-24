# 002: How agents share memory

## Agents share what they publish, never their transcripts

Sending every agent everything would multiply the cost by the number of agents and bury each one
in detail it does not need. Instead there are three small things, each with its own job:

|            | Answers                  | Lives for   | Changes by                                   |
| ---------- | ------------------------ | ----------- | -------------------------------------------- |
| Task board | Who is doing what?       | one run     | update, checked against a revision           |
| Facts      | What have we settled?    | the project | adding; a correction supersedes the old fact |
| Messages   | What do I need from you? | one run     | adding                                       |

The briefing at the top of each prompt holds the board and at most five matching facts. The rest
is behind search tools, so prompts stay small as memory grows.

## Memory is served over HTTP from inside the harness

The usual choice for a local MCP server is stdio, where each agent starts its own copy and the
copies share a database file. One server inside the harness is better here:

- The harness sees every change as it happens, so it can log it, print it and wake a waiting agent.
- One process owns the database.
- When agents move into containers in phase 4, they need a port, not a shared file.

The cost is a listening port. It is bound to 127.0.0.1 and every agent has its own random token.
The token also says who is calling, so an agent cannot write as someone else. It travels in the
environment, because command-line arguments are visible to every user of the machine.

## Writes that race are refused, not merged

An agent reads the board, thinks for a minute, then writes. If something changed in between, a
plain write would erase it without anyone noticing: a lost update. Holding a lock while a model
thinks would block everyone, so each task has a `revision`, and a write must name the one it read.
The check is part of the `UPDATE` statement itself. Checking first and writing second would leave
a gap for the same race.

Facts follow the same idea. Two agents may correct the same fact, but only the first replacement
is accepted. The second is told what replaced it.

## Reading a message does not consume it

Agents pass the last message id they saw and get everything newer. If a response is lost, asking
again returns the same messages. Marking messages as read on delivery would lose them instead.

## Waiting always ends

`message_read` can wait for a message, so an agent need not poll. Two agents could wait for each
other, so a wait lasts at most 45 seconds, which is also under Codex's 60-second limit on tool
calls. It ends early when every teammate has finished.

## Agents with the same task do not share memory

The point of `--both` is two independent attempts. If they could see each other's findings, the
second would follow the first, and agreement between them would mean little.

## Known gaps

- An agent that has finished cannot be woken by a message. Sending to it is refused, and messages
  it never read are counted in the report. Resuming agents comes with the merge pipeline.
- Facts are stored as written. Secrets are not redacted until phase 3.
- Search matches words, not meaning. Move to embeddings if real runs show missed facts.
