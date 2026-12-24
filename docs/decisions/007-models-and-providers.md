# 007: Choosing models, and adding providers

## A provider is data

Most vendors copy OpenAI's Chat Completions protocol. They differ in a name, an address and a key. So
there are two adapters in code, one per protocol, and a list of providers that is only data. The
"Add a provider" form adds an entry to that list. A vendor with a protocol of its own would still need
an adapter.

This is the strategy pattern with the configuration kept apart from it. A plugin per company would have
meant nearly the same code many times.

## Where the entries live

The user's own providers are in `~/.config/dichestra/providers.json`, and never in a repository. An
entry says which key goes to which address. If a repository could bring one, cloning it would be enough
to send your key to its author.

Which model has which role is saved per project, in `.dichestra/team.json`. It can only name providers
that you have.

## Keys are not saved

An entry has the name of an environment variable, not the key. So no file and no browser page contains
a key. The price is that you have to set the variable and start Dichestra again. Storing keys in the
system's keychain would be more comfortable, and can be added later without changing the entries.

Some rules guard against sending a key to the wrong place:

- The variables of known vendors cannot be used for an address that you typed in.
- A key is only sent over https, except to your own machine.
- With `DICHESTRA_` in front of its name, a key goes to Dichestra only and not to the agents.
- `DICHESTRA_API_KEY` used to replace the key of any vendor. With several vendors in one run, one
  vendor would have received another's key. It now goes only to the address in `--coordinator-url`.

## A test instead of a list of features

Vendors describe what their models can do in different ways, or not at all. So before a model gets a
role, it has to do a tiny task: call a tool, and go on with the answer. That runs through the same loop
as the real work. It costs a few hundred tokens, once for each model and start of Dichestra.

This shows that a model can take part. It does not show that its plans are good. That needs the evals
in phase 11.

## Three roles

- **Plans:** one model. It needs tool calls and nothing else.
- **Builds:** Claude Code and Codex. Writing code needs an agent with an editor and a shell, and we do
  not build one for plain models.
- **Reviews:** the agents review each other, or one agent or model reviews everything. A model has no
  program of its own, so it gets the coordinator's tools for reading. It sees committed files only, with
  known kinds of secrets taken out. It cannot run anything.

Nobody reviews their own work. If the chosen reviewer wrote a change, the other agent reviews it. A
team in which that is impossible is refused when you choose it, and not after half an hour of work.

A change of roles counts from the next goal on. A running goal keeps the members it started with.

## Dragging

The panel uses dnd-kit. Its older package has had no release since 2024, so this uses the newer
`@dnd-kit/react`. That is still below version 1.0, so its version is pinned. Everything that can be
dragged also has a button next to it, and dragging works with the keyboard.

## Known gaps

- Prices are not known here, so costs of plain models show as "unknown". That comes with budgets in
  phase 10.
- Models cannot be switched during a run. That is phase 10 as well.
- A model from the same vendor as the author can be the reviewer. It is allowed, but it is likely to
  miss the same things.
