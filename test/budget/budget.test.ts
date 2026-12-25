import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { Budget, BudgetSpent, type BudgetState } from "../../src/budget/budget.js";
import { costOf, listPrice, type Price, priceFor } from "../../src/budget/prices.js";
import { modelWithin } from "../../src/budget/spending.js";
import type { ModelAdapter, ModelRequest } from "../../src/models/types.js";

const price: Price = { input: 1, output: 10 };
const request: ModelRequest = {
  system: "",
  messages: [{ role: "user", blocks: [{ type: "text", text: "go" }] }],
  tools: [],
};

/** A model that always uses all it is allowed to, after a random wait. */
const greedy = (price: Price) => {
  const bill = { usd: 0, calls: 0 };
  const model: ModelAdapter = {
    id: "own/greedy",
    async complete({ maxOutputTokens = 1e9 }) {
      bill.calls++;
      await sleep(Math.random() * 5);
      const usage = { inputTokens: 20, cachedInputTokens: 0, outputTokens: maxOutputTokens };
      bill.usd += costOf(usage, price);
      return { message: { role: "assistant", blocks: [] }, stop: "end", usage };
    },
  };
  return { model, bill };
};

it("never spends more than the limit, however many calls run at once", async () => {
  const limit = 10;
  const states: BudgetState[] = [];
  const budget = new Budget(limit, (state) => states.push(state));
  const { model, bill } = greedy(price);
  const careful = modelWithin(model, { budget, priceOf: () => price });
  const results = await Promise.allSettled(
    Array.from({ length: 50 }, async () => {
      for (let call = 0; call < 20; call++) await careful.complete(request);
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") expect(result.reason).toBeInstanceOf(BudgetSpent);
  }
  expect(bill.calls).toBeGreaterThan(10);
  expect(bill.usd).toBeGreaterThan(0.9 * limit);
  expect(bill.usd).toBeLessThanOrEqual(limit);
  expect(Math.max(...states.map(({ spent, held }) => spent + held))).toBeLessThanOrEqual(
    limit + 1e-9,
  );
  expect(budget.state.held).toBeCloseTo(0);
  expect(budget.state.spent).toBeCloseTo(bill.usd);
});

it("gives back what was not used, once", () => {
  const budget = new Budget(1);
  const hold = budget.hold(0.8);
  expect(() => budget.hold(0.3)).toThrow("$0.80 is set aside");
  hold.settle(0.1);
  hold.settle(0.1);
  expect(budget.state).toEqual({ limit: 1, spent: 0.1, held: 0 });
});

it("shares money between agents that start together, and keeps some for reviews", () => {
  const budget = new Budget(1);
  expect(budget.shares(2).map(({ usd }) => usd)).toEqual([0.35, 0.35]);
  expect(budget.half().usd).toBeCloseTo(0.15);
  const small = new Budget(0.1);
  expect(() => small.shares(2)).toThrow(BudgetSpent);
  // All or nothing.
  expect(small.state.held).toBe(0);
});

it("counts a call as if it cost everything, unless the vendor refused it", async () => {
  const budget = new Budget(1);
  const errors = [
    Object.assign(new Error("Too many requests"), { status: 429 }),
    new Error("Connection lost"),
  ];
  const model = { id: "own/broken", complete: () => Promise.reject(errors.shift()) };
  const careful = modelWithin(model, { budget, priceOf: () => price });
  await expect(careful.complete(request)).rejects.toThrow("Too many requests");
  expect(budget.state.spent).toBe(0);
  await expect(careful.complete(request)).rejects.toThrow("Connection lost");
  expect(budget.state.spent).toBeGreaterThan(0.4);
  expect(budget.state.held).toBeCloseTo(0);
});

it("knows what vendors ask, with the discount for cached input", () => {
  expect(listPrice("anthropic/claude-opus-5-6")).toMatchObject({ input: 4, output: 20 });
  expect(listPrice("toString")).toBeUndefined();
  const usage = { inputTokens: 1e6, cachedInputTokens: 5e5, outputTokens: 1e5 };
  expect(costOf(usage, { input: 4, output: 20, cached: 0.4 })).toBeCloseTo(2 + 0.2 + 2);
  // Usage does not tell what was written to the cache, so all that is new counts as written.
  expect(costOf(usage, { input: 4, output: 20, cached: 0.4, cacheWrite: 5 })).toBeCloseTo(4.7);
  const long = { over: 200_000, input: 8, output: 30 };
  expect(priceFor({ ...price, long }, 200_000).input).toBe(1);
  expect(priceFor({ ...price, long }, 200_001).input).toBe(8);
});
