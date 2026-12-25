import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Agent, AgentAdapter } from "../agents/types.js";
import { DEFAULT_PLANNER, splitName } from "../models/providers.js";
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

const lineupSchema = z.strictObject({
  /** The model that plans, as <provider>/<model>. */
  planner: line,
  /** A model, the id of an agent, or EACH_OTHER. */
  reviewer: line,
  agents: z.record(z.string(), z.strictObject({ on: z.boolean(), model: agentModel.optional() })),
});
type Lineup = z.infer<typeof lineupSchema>;

/** One change at a time, so that two browser tabs do not undo each other's. */
export const teamChange = z.union([
  z.strictObject({ planner: line }),
  z.strictObject({ reviewer: line }),
  z.strictObject({ agent: z.string(), on: z.boolean() }),
  z.strictObject({ agent: z.string(), model: agentModel.nullable() }),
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
  /** The agents that get tasks. */
  agents: Record<string, Agent>;
  reviewer: Reviewer | undefined;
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
    const saved = await load(file, Object.keys(options.adapters));
    const current = (options.overrides ?? []).reduce(changed, saved);
    return new Team(file, options, saved, current);
  }

  /** Throws with the reason if the team cannot work as it is. */
  members(): Members {
    return { model: this.model(this.current.planner), ...this.workers() };
  }

  /** Everyone but the planner, for work that needs no plan by a model. */
  workers(): Omit<Members, "model"> {
    const problem = this.reviewProblem(this.current);
    if (problem) throw new Error(problem);
    const { agents } = this.current;
    const working = Object.keys(agents).filter((id) => agents[id]?.on);
    return {
      agents: Object.fromEntries(working.map((id) => [id, this.agent(id)])),
      reviewer: this.reviewer(),
    };
  }

  /** An agent with the model chosen for it, whether it is on or not. */
  agent(id: string): Agent {
    const adapter = this.options.adapters[id];
    if (!adapter) throw new Error(`There is no agent named ${id}`);
    return { adapter, model: this.current.agents[id]?.model };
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
    const model = "planner" in change ? change.planner : modelIn(change, this.options.adapters);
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
    const { planner, reviewer } = this.current;
    const names = [planner, ...(reviewer.includes("/") ? [reviewer] : [])];
    return [...new Set(names.map((name) => name.split("/")[0] ?? ""))];
  }

  view() {
    const { planner, reviewer, agents } = this.current;
    let problem: string | undefined;
    try {
      this.members();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    return {
      planner,
      reviewer,
      agents: Object.entries(this.options.adapters).map(([id, { label }]) => {
        const { on = true, model } = agents[id] ?? {};
        return { id, label, on, ...(model ? { model } : {}) };
      }),
      ...(problem ? { problem } : {}),
    };
  }

  private model(name: string): ModelAdapter {
    return this.options.createModel?.(name) ?? this.options.providers.adapter(name);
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

function modelIn(change: TeamChange, agents: Record<string, unknown>): string | undefined {
  if (!("reviewer" in change)) return undefined;
  const { reviewer } = change;
  return reviewer === EACH_OTHER || reviewer in agents ? undefined : reviewer;
}

function changed(lineup: Lineup, change: TeamChange): Lineup {
  if ("planner" in change) {
    splitName(change.planner);
    return { ...lineup, planner: change.planner };
  }
  if ("reviewer" in change) return { ...lineup, reviewer: change.reviewer };
  const { on, model } = lineup.agents[change.agent] ?? { on: true };
  const next =
    "on" in change
      ? { on: change.on, ...(model ? { model } : {}) }
      : { on, ...(change.model ? { model: change.model } : {}) };
  return { ...lineup, agents: { ...lineup.agents, [change.agent]: next } };
}

async function load(file: string, ids: string[]): Promise<Lineup> {
  const text = await readFile(file, "utf8").catch(() => undefined);
  const everyone = Object.fromEntries(ids.map((id) => [id, { on: true }]));
  if (text === undefined) {
    return { planner: DEFAULT_PLANNER, reviewer: EACH_OTHER, agents: everyone };
  }
  try {
    const lineup = lineupSchema.parse(JSON.parse(text));
    return { ...lineup, agents: { ...everyone, ...lineup.agents } };
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new Error(`${file} cannot be used. Correct or delete it:\n${reason}`);
  }
}
