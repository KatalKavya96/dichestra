import { type AgentOutcome, type RunAgentOptions, runAgent } from "../agents/process.js";
import type { Agent, AgentJob } from "../agents/types.js";
import type { EventLog } from "../event-log.js";
import type { ModelAdapter, ModelRequest } from "../models/types.js";
import { Budget, BudgetSpent, type Hold } from "./budget.js";
import { costOf, newInput, type Price, priceFor } from "./prices.js";

/** Agents notice the limit only after the call that crosses it. */
const HEADROOM = 0.85;
/** An answer this short is no use, and a cut-off one is paid for all the same. */
const LEAST_OUTPUT = 2_000;
const MOST_OUTPUT = 64_000;
/** A token is rarely less than two bytes, so this guesses too many and not too few. */
const BYTES_PER_TOKEN = 2;

/** A budget, and what it needs to know about prices. */
export interface Spending {
  budget: Budget;
  /** By the name of the model, as <provider>/<model>. */
  priceOf: (name: string) => Price | undefined;
}

export interface BudgetOptions {
  usd: number;
  priceOf: Spending["priceOf"];
}

/** Every change goes to the log, so the interface and a replay show the same numbers. */
export function openBudget(
  options: BudgetOptions | undefined,
  log: EventLog,
): Spending | undefined {
  if (!options) return undefined;
  const { usd, priceOf } = options;
  return { priceOf, budget: new Budget(usd, (state) => log.append(null, "budget", state)) };
}

/** The name to look up the price of an agent's model with, if the agent does not report costs. */
export function pricedAs({ adapter, model }: Agent): string | undefined {
  const { priceFrom } = adapter.capabilities;
  return priceFrom && model ? `${priceFrom}/${model}` : undefined;
}

/**
 * Runs an agent with the money set aside for it. The agent's own program stops it, since
 * only that sees each call.
 */
export async function runAgentWithin(
  agent: Agent,
  job: Omit<AgentJob, "model" | "budget">,
  options: RunAgentOptions,
  spending: Spending | undefined,
  hold: Hold | undefined,
): Promise<AgentOutcome> {
  const { adapter, model } = agent;
  const withModel: AgentJob = { ...job, ...(model ? { model } : {}) };
  if (!spending || !hold) return runAgent(adapter, withModel, options);
  const name = pricedAs(agent);
  const price = name ? spending.priceOf(name) : undefined;
  // If something goes wrong here, the money counts as spent. It may well be.
  let cost = hold.usd;
  try {
    const budget = { usd: hold.usd * HEADROOM, ...(price ? { price } : {}) };
    const outcome = await runAgent(adapter, { ...withModel, budget }, options);
    const { costUsd, usage } = outcome;
    cost = costUsd ?? (usage && price ? costOf(usage, price) : hold.usd);
    return outcome;
  } finally {
    hold.settle(cost);
  }
}

/** The same model, but each call first sets aside the most that it can cost. */
export function modelWithin(model: ModelAdapter, spending: Spending | undefined): ModelAdapter {
  if (!spending) return model;
  if (model.within) return model.within(spending);
  const { budget, priceOf } = spending;
  return {
    id: model.id,
    async complete(request) {
      const price = priceOf(model.id);
      if (!price) throw new Error(`The price of ${model.id} is not known`);
      const inputTokens = Math.ceil(sizeOf(request) / BYTES_PER_TOKEN);
      const { output, ...rest } = priceFor(price, inputTokens);
      const inputCost = (inputTokens * newInput({ output, ...rest })) / 1e6;
      // Not all of it, because someone else may need to make a call at the same time.
      const forOutput = budget.available / 2 - inputCost;
      const affordable = output > 0 ? Math.floor((forOutput * 1e6) / output) : MOST_OUTPUT;
      if (forOutput < 0 || affordable < LEAST_OUTPUT) throw new BudgetSpent(budget.state);
      const maxOutputTokens = Math.min(MOST_OUTPUT, affordable);
      const hold = budget.hold(inputCost + (maxOutputTokens * output) / 1e6);
      let cost = hold.usd;
      try {
        const response = await model.complete({ ...request, maxOutputTokens });
        const { usage } = response;
        // Not every vendor of an OpenAI-like API says what was used.
        if (usage.inputTokens > 0) cost = costOf(usage, priceFor(price, usage.inputTokens));
        return response;
      } catch (error) {
        // Vendors do not charge for a request that they refused. After a lost connection
        // they may, so then there is no status and the whole amount counts.
        if (typeof (error as { status?: unknown }).status === "number") cost = 0;
        throw error;
      } finally {
        hold.settle(cost);
      }
    },
  };
}

function sizeOf({ system, messages, tools }: ModelRequest): number {
  // The vendor's own version of a message is the one that is sent.
  const sent = messages.map(({ native, blocks }) => native ?? blocks);
  return Buffer.byteLength(JSON.stringify([system, sent, tools]));
}
