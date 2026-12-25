import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Agent, AgentAdapter } from "../agents/types.js";
import { type BudgetOptions, pricedAs } from "../budget/spending.js";
import { DEFAULT_PLANNER } from "../models/providers.js";
import { signedInModel } from "../models/signed-in.js";
import type { ModelAdapter } from "../models/types.js";
import type { Reviewer } from "../pipeline/review.js";
import { STATE_DIR } from "../worktree.js";
import { probe } from "./probe.js";
import type { ProviderStore } from "./provider-store.js";

/** The agents review each other's work. */
export const EACH_OTHER = "each-other";

const line = z.string().trim().min(1).max(200);
/** Goes to an agent's command line, where a leading dash would make it an option. */
const agentModel = line.regex(/^[^-]/, "This is not the name of a model");

export const lineupSchema = z.strictObject({
  /**
   * The model that plans, as <provider>/<model>. With the id of an agent in place of the
   * provider, it is reached through that agent's program and sign-in. The id alone means the
   * model that the agent builds with.
   */
  planner: line,
  /** A model as above, the id of an agent, or EACH_OTHER. */
  reviewer: line,
  /** The model that takes over if the planner fails. */
  backup: line.optional(),
  /** The most that one goal may cost, in US dollars. */
  budgetUsd: z.number().positive().max(10_000).optional(),
  agents: z.record(
    z.string(),
    z.strictObject({
      on: z.boolean(),
      model: agentModel.optional(),
      /** For tasks that the planner calls easy. */
      easyModel: agentModel.optional(),
    }),
  ),
});
export type Lineup = z.infer<typeof lineupSchema>;

/** One change at a time, so that two browser tabs do not undo each other's. */
export const teamChange = z.union([
  z.strictObject({ planner: line }),
  z.strictObject({ reviewer: line }),
  z.strictObject({ backup: line.nullable() }),
  z.strictObject({ budgetUsd: lineupSchema.shape.budgetUsd.unwrap().nullable() }),
  z.strictObject({ agent: z.string(), on: z.boolean() }),
  z.strictObject({ agent: z.string(), model: agentModel.nullable() }),
  z.strictObject({ agent: z.string(), easyModel: agentModel.nullable() }),
]);
export type TeamChange = z.infer<typeof teamChange>;

export interface TeamOptions {
  adapters: Record<string, AgentAdapter>;
  providers: ProviderStore;
  /** Choices for this time only, such as from the command line. They are not saved. */
  overrides?: TeamChange[];
  /** Whether work is reviewed at all. */
  merge?: boolean;
  /** For tests. */
  createModel?: (name: string) => ModelAdapter | undefined;
}

/** Who takes part in one goal. */
export interface Members {
  model: ModelAdapter;
  backup: ModelAdapter | undefined;
  /** The agents that get tasks. */
  agents: Record<string, Agent>;
  reviewer: Reviewer | undefined;
  budget: BudgetOptions | undefined;
}

/**
 * Who does what in this project: which model plans, which agents build, and who reviews.
 * A change counts from the next goal on, because a running one keeps the members it has.
 */
export class Team {
  /** Models that have shown they can call tools. */
  private readonly proven = new Set<string>();

  private constructor(
    private readonly file: string,
    private readonly options: TeamOptions,
    /** What is on disk. */
    private saved: Lineup,
    /** The same, with this session's overrides. */
    private current: Lineup,
  ) {}

  static async open(repo: string, options: TeamOptions): Promise<Team> {
    const file = path.join(repo, STATE_DIR, "team.json");
    // Whoever has no key can still plan, because the agents need a sign-in anyway.
    const planner =
      options.providers.hasKey("anthropic") || !options.adapters.claude
        ? DEFAULT_PLANNER
        : options.adapters.claude.id;
    const saved = await load(file, Object.keys(options.adapters), planner);
    const current = (options.overrides ?? []).reduce(changed, saved);
    return new Team(file, options, saved, current);
  }

  /** Other people for one time, with the same checks. Nothing is saved. */
  with(lineup: Lineup): Team {
    return new Team(this.file, this.options, this.saved, lineup);
  }

  /** Throws with the reason if the team cannot work as it is. */
  members(): Members {
    const { planner, backup } = this.current;
    const members = {
      model: this.model(planner),
      backup: backup ? this.model(backup) : undefined,
      ...this.workers(),
    };
    this.needPrices([planner, ...(backup ? [backup] : [])]);
    return members;
  }

  /** Everyone but the planner, for work that needs no plan by a model. */
  workers(): Omit<Members, "model" | "backup"> {
    const problem = this.reviewProblem(this.current);
    if (problem) throw new Error(problem);
    const { agents, reviewer } = this.current;
    const working = Object.keys(agents).filter((id) => agents[id]?.on);
    this.needPrices(reviewer.includes("/") ? [reviewer] : []);
    this.needAgentPrices([...working, ...(reviewer in this.options.adapters ? [reviewer] : [])]);
    return {
      budget: this.budget(),
      agents: Object.fromEntries(working.map((id) => [id, this.agent(id)])),
      reviewer: this.reviewer(),
    };
  }

  /** Who works, for others to change. */
  lineup() {
    const { planner, reviewer, agents } = this.current;
    const working = Object.entries(agents).filter(([, { on }]) => on);
    return {
      ...{ planner, reviewer },
      agents: Object.fromEntries(working.map(([id, { on: _, ...models }]) => [id, models])),
    };
  }

  /** One agent that works alone, with nobody to plan or review. */
  soloist(): Pick<Members, "agents" | "budget"> {
    const ids = Object.keys(this.lineup().agents);
    this.needAgentPrices(ids);
    const agents = Object.fromEntries(ids.map((id) => [id, this.agent(id)]));
    return { agents, budget: this.budget() };
  }

  readonly priceOf = (name: string) => this.options.providers.price(name);

  /** Throws if there is no way to tell what this model costs. */
  needPrice(name: string): void {
    const agent = this.signedIn(name);
    if (agent) this.needAgentPrice(agent);
    else if (!this.priceOf(name)) {
      const { pricesFile } = this.options.providers;
      throw new Error(
        `A budget needs the price of ${name}, which is not known. Add it to ${pricesFile}, such as {"${name}": {"input": 1, "output": 5}} in dollars for a million tokens, or remove the budget`,
      );
    }
  }

  /** The limit for one goal, if there is one. */
  budget(): BudgetOptions | undefined {
    const { budgetUsd } = this.current;
    if (!budgetUsd) return undefined;
    return { usd: budgetUsd, priceOf: this.priceOf };
  }

  /** An agent with the model chosen for it, whether it is on or not. */
  agent(id: string): Agent {
    const adapter = this.options.adapters[id];
    if (!adapter) throw new Error(`There is no agent named ${id}`);
    const { model, easyModel } = this.current.agents[id] ?? {};
    return { adapter, model, easyModel };
  }

  reviewer(): Reviewer | undefined {
    const { reviewer } = this.current;
    if (reviewer === EACH_OTHER) return undefined;
    if (reviewer in this.options.adapters) return this.agent(reviewer);
    return { api: this.model(reviewer) };
  }

  /** A model gets a role only after it has shown that it can do it. */
  async change(change: TeamChange): Promise<void> {
    if ("agent" in change) this.agent(change.agent);
    const model = modelIn(change, this.options.adapters);
    if (model && !this.proven.has(model)) {
      await probe(this.model(model));
      this.proven.add(model);
    }
    const next = changed(this.current, change);
    const problem = this.reviewProblem(next);
    if (problem) throw new Error(problem);
    // Nothing waits between reading and replacing these, so changes cannot overwrite each other.
    this.current = next;
    this.saved = changed(this.saved, change);
    await writeFile(this.file, `${JSON.stringify(this.saved, null, 2)}\n`);
  }

  /** The providers whose models have a role. */
  get providersInUse(): string[] {
    const { planner, reviewer, backup } = this.current;
    const names = [
      planner,
      ...(backup ? [backup] : []),
      ...(reviewer.includes("/") ? [reviewer] : []),
    ];
    return [...new Set(names.map((name) => name.split("/")[0] ?? ""))];
  }

  view() {
    const { planner, reviewer, agents, backup, budgetUsd } = this.current;
    let problem: string | undefined;
    try {
      this.members();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    return {
      planner,
      reviewer,
      ...(backup ? { backup } : {}),
      ...(budgetUsd ? { budgetUsd } : {}),
      agents: Object.entries(this.options.adapters).map(([id, { label }]) => {
        const { on = true, model, easyModel } = agents[id] ?? {};
        return { id, label, on, ...defined({ model, easyModel }) };
      }),
      ...(problem ? { problem } : {}),
    };
  }

  model(name: string): ModelAdapter {
    const own = this.options.createModel?.(name);
    if (own) return own;
    const agent = this.signedIn(name);
    return agent ? signedInModel(name, agent) : this.options.providers.adapter(name);
  }

  /** The agent behind a name such as "claude" or "claude/opus", if it is not a provider's. */
  private signedIn(name: string): Agent | undefined {
    const [id = "", ...rest] = name.split("/");
    if (!Object.hasOwn(this.options.adapters, id)) return undefined;
    const { adapter, model } = this.agent(id);
    const chosen = rest.join("/");
    return { adapter, model: chosen ? agentModel.parse(chosen) : model };
  }

  /** What cannot be counted cannot be limited, so a budget without prices would be a lie. */
  private needPrices(names: string[]): void {
    if (!this.current.budgetUsd) return;
    for (const name of names) this.needPrice(name);
  }

  private needAgentPrices(ids: string[]): void {
    if (!this.current.budgetUsd) return;
    for (const id of new Set(ids)) {
      const { adapter, model, easyModel } = this.agent(id);
      this.needAgentPrice({ adapter, model });
      this.needAgentPrice({ adapter, model: easyModel ?? model });
    }
  }

  private needAgentPrice(agent: Agent): void {
    const { label, capabilities } = agent.adapter;
    if (capabilities.reportsCost) return;
    const name = pricedAs(agent);
    if (!name) {
      throw new Error(
        `${label} does not say what it costs. Choose a model for it, so that the budget can use its price`,
      );
    }
    this.needPrice(name);
  }

  /** Found now, and not after the agents have worked for half an hour. */
  private reviewProblem({ reviewer, agents }: Lineup): string | undefined {
    const working = Object.keys(agents).filter((id) => agents[id]?.on);
    if (working.length === 0) return "At least one agent has to get tasks";
    if (this.options.merge === false) return undefined;
    const [only] = working;
    if (working.length > 1 || !only || (reviewer !== EACH_OTHER && reviewer !== only)) {
      return undefined;
    }
    return `Nobody would review the work of ${this.agent(only).adapter.label}. Choose a model or another agent to review first`;
  }
}

/** The model that gets a role through this change, if any. */
function modelIn(change: TeamChange, agents: Record<string, unknown>): string | undefined {
  if ("planner" in change) return change.planner;
  if ("backup" in change) return change.backup ?? undefined;
  if (!("reviewer" in change)) return undefined;
  const { reviewer } = change;
  return reviewer === EACH_OTHER || reviewer in agents ? undefined : reviewer;
}

function changed(lineup: Lineup, change: TeamChange): Lineup {
  if ("planner" in change) {
    return { ...lineup, planner: change.planner };
  }
  if ("reviewer" in change) return { ...lineup, reviewer: change.reviewer };
  if ("backup" in change) {
    const { backup: _, ...rest } = lineup;
    return change.backup ? { ...rest, backup: change.backup } : rest;
  }
  if ("budgetUsd" in change) {
    const { budgetUsd: _, ...rest } = lineup;
    return change.budgetUsd ? { ...rest, budgetUsd: change.budgetUsd } : rest;
  }
  const { agent, ...values } = change;
  const { on, ...models } = { on: true, ...lineup.agents[agent], ...values };
  const next = { on, ...defined(models) };
  return { ...lineup, agents: { ...lineup.agents, [change.agent]: next } };
}

/** Without the entries that have no value. */
function defined<T extends object>(values: T) {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined && value !== null),
  ) as { [Key in keyof T]?: NonNullable<T[Key]> };
}

async function load(file: string, ids: string[], planner: string): Promise<Lineup> {
  const text = await readFile(file, "utf8").catch(() => undefined);
  const everyone = Object.fromEntries(ids.map((id) => [id, { on: true }]));
  if (text === undefined) {
    return { planner, reviewer: EACH_OTHER, agents: everyone };
  }
  try {
    const lineup = lineupSchema.parse(JSON.parse(text));
    return { ...lineup, agents: { ...everyone, ...lineup.agents } };
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new Error(`${file} cannot be used. Correct or delete it:\n${reason}`);
  }
}
