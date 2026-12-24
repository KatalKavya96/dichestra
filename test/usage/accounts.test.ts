import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import { childEnv } from "../../src/process-group.js";
import { type AccountOptions, accountsFor } from "../../src/usage/accounts.js";
import { AccountReader } from "../../src/usage/reader.js";
import { FAKE_AGENT } from "../helpers.js";

/** A vendor's API with one fixed answer. */
async function vendor(answer: object) {
  const seen: { url: string; headers: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  return { seen, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const read = (id: string, options: Partial<AccountOptions>) =>
  new AccountReader(
    accountsFor({ provider: "test", claudeLimits: () => undefined, env: {}, ...options }),
  ).read(id);

it("asks Anthropic for the month's cost, which comes in cents", async () => {
  const { seen, address } = await vendor({
    data: [{ cost: { amount: "41280.000000", currency: "USD" }, group: {} }],
    ...{ data_refreshed_at: "2026-12-24T10:00:00Z", has_more: false, next_page: null },
  });
  const answer = await read("anthropic", {
    ...{ provider: "anthropic", env: { ANTHROPIC_ADMIN_KEY: "admin" } },
    addresses: { anthropic: address },
  });
  expect(answer).toEqual({
    figures: [{ name: "Spent this month", amount: 412.8, currency: "USD" }],
    asOf: "2026-12-24T10:00:00Z",
  });
  expect(seen[0]?.url).toMatch(/^\/v1\/organizations\/analytics\/cost\?starting_at=\d{4}-\d\d-01/);
});

it("adds up OpenAI's days", async () => {
  const day = (value: number) => ({
    ...{ object: "bucket", start_time: 1, end_time: 2 },
    results: [{ object: "organization.costs.result", amount: { value, currency: "usd" } }],
  });
  const { seen, address } = await vendor({ object: "page", data: [day(1.5), day(0.25)] });
  const answer = await read("openai", {
    ...{ provider: "openai", env: { OPENAI_ADMIN_KEY: "admin" }, addresses: { openai: address } },
  });
  expect(answer).toMatchObject({ figures: [{ amount: 1.75 }] });
  expect(seen[0]?.headers.authorization).toBe("Bearer admin");
});

it("reads DeepSeek's balance and OpenRouter's use with the coordinator's own key", async () => {
  const deepseek = await vendor({ balance_infos: [{ currency: "CNY", total_balance: "110.00" }] });
  expect(
    await read("deepseek", {
      ...{ provider: "deepseek", env: { DEEPSEEK_API_KEY: "k" } },
      addresses: { deepseek: deepseek.address },
    }),
  ).toMatchObject({ figures: [{ name: "Balance left", amount: 110, currency: "CNY" }] });

  const openrouter = await vendor({ data: { usage_monthly: 25.5, limit_remaining: 74.5 } });
  expect(
    await read("openrouter", {
      ...{ provider: "openrouter", env: { OPENROUTER_API_KEY: "k" } },
      addresses: { openrouter: openrouter.address },
    }),
  ).toMatchObject({ figures: [{ amount: 25.5 }, { amount: 74.5 }] });
});

it("says what is missing instead of showing a number", async () => {
  const missing = (text: string) => ({ missing: expect.stringContaining(text) });
  expect(await read("anthropic", { provider: "anthropic" })).toEqual(
    missing("ANTHROPIC_ADMIN_KEY"),
  );
  expect(await read("xai", { provider: "xai" })).toEqual(missing("no official way"));
  expect(await read("claude-code", {})).toEqual(missing("only while it works"));
  expect(await read("codex", { codexBinary: "/nowhere/codex" })).toEqual(missing("Could not find"));
  // The vendor's key must not go to an address that is not the vendor's.
  const env = { ANTHROPIC_ADMIN_KEY: "admin" };
  expect(await read("anthropic", { provider: "anthropic", customAddress: true, env })).toEqual(
    missing("address of your own"),
  );
});

it("asks Codex itself about its plan", async () => {
  expect(await read("codex", { codexBinary: FAKE_AGENT })).toMatchObject({
    figures: [
      { name: "5-hour limit", usedPercent: 12, resetsAt: "2100-01-01T00:00:00.000Z" },
      { name: "Weekly limit", usedPercent: 34 },
    ],
  });
});

it("asks a vendor once, however many look, and again after a failure is old", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const ask = vi.fn(async () => ({ figures: [], asOf: "now" }));
  ask.mockRejectedValueOnce(new Error("busy"));
  const reader = new AccountReader([{ id: "a", name: "A", read: ask }]);
  expect(await Promise.all([reader.read("a"), reader.read("a")])).toEqual([
    { missing: "busy" },
    { missing: "busy" },
  ]);
  expect(ask).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(31_000);
  expect(await reader.read("a")).toMatchObject({ asOf: "now" });
  vi.advanceTimersByTime(31_000);
  await reader.read("a");
  expect(ask).toHaveBeenCalledTimes(2);
});

it("keeps admin keys away from the agents", () => {
  vi.stubEnv("ANTHROPIC_ADMIN_KEY", "a");
  vi.stubEnv("OPENAI_ADMIN_KEY", "b");
  onTestFinished(() => void vi.unstubAllEnvs());
  const env = childEnv();
  expect(env.ANTHROPIC_ADMIN_KEY ?? env.OPENAI_ADMIN_KEY).toBeUndefined();
  expect(env.PATH).toBe(process.env.PATH);
});
