import type { Usage } from "../agents/types.js";
import list from "./prices.json" with { type: "json" };

/** US dollars for a million tokens. */
export interface Price {
  input: number;
  output: number;
  /** For what comes from the vendor's cache. */
  cached?: number | undefined;
  /** For what goes into it. */
  cacheWrite?: number | undefined;
  /** Some vendors charge more for all of a call that is longer than this. */
  long?: (Omit<Price, "long"> & { over: number }) | undefined;
}

export const PRICES_AS_OF: string = list.asOf;

/** What a vendor asks for its own model, by our name for it, such as "openai/gpt-5". */
export const listPrice = (name: string): Price | undefined =>
  Object.hasOwn(list.models, name) ? (list.models as Record<string, Price>)[name] : undefined;

/**
 * What a call costs, or many calls together. Usage does not say what was written to the
 * cache, so everything new counts as written. That is never too little.
 */
export function costOf(usage: Usage, price: Price): number {
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  const { input, cached = input, output } = price;
  const fresh = inputTokens - cachedInputTokens;
  return (fresh * newInput(price) + cachedInputTokens * cached + outputTokens * output) / 1e6;
}

export const newInput = ({ input, cacheWrite = 0 }: Price) => Math.max(input, cacheWrite);

/** The price for one call with this much input. */
export const priceFor = (price: Price, inputTokens: number): Price =>
  price.long && inputTokens > price.long.over ? price.long : price;
