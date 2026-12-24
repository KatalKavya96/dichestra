# 005: A chat in the browser, drawn from the log

`dichestra ui` starts a server on your machine and prints a link. The page behind it does what
`dichestra goal` does in the terminal: you give a goal, approve the plan, follow the agents and decide
about the merge.

## The browser draws the log

Every run already writes each event to a log. The server sends exactly those entries, and the page works
out what to show from them. There is no second source of truth that could disagree with the log.

Several things follow from this for free. A reload, a lost connection and a run from last week all take
the same path: read entries, apply them. What the page shows is already redacted. The replay in phase 6
can use the same code.

It needed the log to be complete, so the plan, your decision and the end of a run are now entries too.

## Each browser has a position, not a queue

The server keeps one list of entries. Each browser is a position in it. A browser that is slow, or was
away, is just further behind. Nothing piles up for it, because the server waits until the connection has
room before it reads on. After a reconnect the browser names its position and continues from there. An
id that changes with each start tells it when positions no longer mean anything.

This is how Kafka treats its consumers. A queue per browser would need a limit, and a rule for what to
drop when it is reached.

We read a plain stream with `fetch` instead of using WebSockets, because only the server has a stream to
send. The browser's own actions are ordinary requests. `EventSource` does not fit, since it cannot send
the header with the secret.

## Drawing once per frame

Six agents can produce hundreds of events a second, and a screen shows about 60 frames. Entries are
collected and applied once per frame. Only objects that changed are replaced, so a panel redraws only
for news of its own thread. Long lists draw only the lines in view.

Measured with six threads at 50 messages a second each, on top of 12,000 earlier ones: a steady 60
frames per second in headless Chromium.

## A local server is not private by itself

Any website you visit can send requests to a port on your machine, and this server can start agents and
change your branch.

- Every request needs a secret that is only in the printed link. It comes after the `#`, which browsers
  do not send to servers, and the page removes it from the address bar.
- Requests under any other host name are refused, so a website cannot point its own name at your machine.
- Models write part of what the page shows. A content security policy stops that text from loading
  anything from elsewhere, such as an image whose address carries your code.

## A click names what it approves

Approving sends the number of the plan you saw, and merging sends the commit. If a newer plan has
arrived in the meantime, or another tab was faster, the server refuses. Otherwise a click could approve
something nobody read.

## Dockview for panels, plain CSS for the rest

Panels can be moved, split, resized and closed, and their arrangement is saved in the project. Writing
that ourselves would take weeks. Dockview's keyboard support is only in its paid edition, so the panel
menu offers the same moves without dragging.

The design document also lists Tailwind, shadcn/ui and Motion. So far the page has a few buttons, two
kinds of card and one animation. They can come in with the polish of phase 8, if it needs them.

## Known gaps

- One goal at a time.
- The coordinator starts fresh with each goal. It is told the last five goals, its answers and whether
  you took the result, but not everything it read.
- You cannot write to an agent while it works, or comment on a diff.
- The page shows the last ten runs. A run started in another terminal appears after a restart.
