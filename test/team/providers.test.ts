import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { type NewProvider, ProviderStore } from "../../src/team/provider-store.js";
import { tempDir } from "../helpers.js";

const OLLAMA = {
  name: "My Ollama",
  protocol: "openai",
  baseURL: "http://localhost:11434/v1/",
} as const;

it("keeps a provider for next time, and removes it again", async () => {
  const directory = path.join(await tempDir(), "not-there-yet");
  const store = await ProviderStore.open({ directory, env: {} });
  await store.add(OLLAMA, true);
  expect(store.adapter("my-ollama/qwen/qwen3").id).toBe("my-ollama/qwen/qwen3");
  await expect(store.add(OLLAMA, true)).rejects.toThrow("already a provider named My Ollama");

  const later = await ProviderStore.open({ directory, env: {} });
  expect(later.list().at(-1)).toEqual({
    ...{ id: "my-ollama", name: "My Ollama", own: true },
    baseURL: "http://localhost:11434/v1",
  });
  await later.remove("my-ollama");
  expect(() => later.get("my-ollama")).toThrow("Known providers: anthropic, openai");
  expect(JSON.parse(await readFile(path.join(directory, "providers.json"), "utf8"))).toEqual([]);
});

it("checks that somebody answers before it adds a provider", async () => {
  const store = await ProviderStore.open({ directory: await tempDir(), env: {} });
  await expect(store.add({ ...OLLAMA, baseURL: "http://127.0.0.1:9/v1" })).rejects.toThrow();
  expect(store.list().some(({ own }) => own)).toBe(false);
});

it("refuses entries that would send a key where it does not belong", async () => {
  const directory = await tempDir();
  const store = await ProviderStore.open({ directory, env: {} });
  const add = (change: Partial<NewProvider>) => store.add({ ...OLLAMA, ...change }, true);
  const baseURL = "https://example.com/v1";
  for (const keyVariable of ["OPENAI_API_KEY", "ANTHROPIC_ADMIN_KEY", "DICHESTRA_XAI_API_KEY"]) {
    await expect(add({ baseURL, keyVariable })).rejects.toThrow("another vendor");
  }
  await expect(add({ baseURL, keyVariable: "sk-abcdef123456" })).rejects.toThrow("and not the key");
  await expect(add({ baseURL: "http://example.com", keyVariable: "K" })).rejects.toThrow("https");
  await expect(add({ baseURL: "https://me:pw@example.com" })).rejects.toThrow("password");
  await expect(add({ baseURL: "file:///etc/passwd" })).rejects.toThrow("full address");

  // The same rules hold for a file that was edited by hand.
  const entry = { id: "x", ...OLLAMA, baseURL, keyVariable: "OPENAI_API_KEY" };
  await writeFile(path.join(directory, "providers.json"), JSON.stringify([entry]));
  await expect(ProviderStore.open({ directory, env: {} })).rejects.toThrow("another vendor");
});

it("says which key is missing, and never shows one", async () => {
  const env = { XAI_API_KEY: "secret-x", DICHESTRA_DEEPSEEK_API_KEY: "secret-d" };
  const store = await ProviderStore.open({ directory: await tempDir(), env });
  const missing = store.list().flatMap(({ id, missing }) => (missing ? [id] : []));
  expect(missing).toEqual(["openai", "qwen", "openrouter"]);
  expect(JSON.stringify(store.list())).not.toContain("secret");
  expect(() => store.adapter("openai/x")).toThrow("Set OPENAI_API_KEY");
  expect(() => store.adapter("gpt")).toThrow("<provider>/<model>");
});

it("uses another address for a vendor without the vendor's key", async () => {
  const options = { directory: await tempDir(), env: {} };
  const redirect = { id: "openai", baseURL: "http://localhost:1" };
  const store = await ProviderStore.open({ ...options, redirect });
  expect(store.isVendor("openai")).toBe(false);
  expect(store.isVendor("xai")).toBe(true);
  // No key is needed there, so none is missing.
  expect(store.list().find(({ id }) => id === "openai")).not.toHaveProperty("missing");
  const unknown = { ...redirect, id: "nope" };
  await expect(ProviderStore.open({ ...options, redirect: unknown })).rejects.toThrow("Unknown");
});

it("uses list prices only for the vendor itself, and the user's prices before that", async () => {
  const directory = await tempDir();
  await writeFile(
    path.join(directory, "prices.json"),
    JSON.stringify({ "openai/gpt-new": { input: 1, output: 2 } }),
  );
  const direct = await ProviderStore.open({ directory, env: {} });
  expect(direct.price("openai/gpt-new")).toEqual({ input: 1, output: 2 });
  expect(direct.price("openai/gpt-5")?.input).toBeGreaterThan(0);
  expect(direct.price("nobody/gpt-5")).toBeUndefined();
  await writeFile(path.join(directory, "prices.json"), '{"openai/gpt-5": {"input": -1}}');
  await expect(ProviderStore.open({ directory, env: {} })).rejects.toThrow("prices.json cannot");
});
