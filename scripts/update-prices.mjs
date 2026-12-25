// Refreshes src/budget/prices.json from the price list that LiteLLM maintains (MIT license).
// Run it with: node scripts/update-prices.mjs
import { writeFile } from "node:fs/promises";

const SOURCE =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
/** Their name for a provider, and ours. */
const PROVIDERS = {
  anthropic: "anthropic",
  openai: "openai",
  deepseek: "deepseek",
  xai: "xai",
  dashscope: "qwen",
  openrouter: "openrouter",
};

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`${SOURCE} answered ${response.status}`);
const list = await response.json();

/** Per token becomes per million, without the noise of floating point. */
const million = (value) => Number((value * 1e6).toPrecision(8));
const models = {};
for (const [name, entry] of Object.entries(list)) {
  const provider = PROVIDERS[entry.litellm_provider];
  if (!provider || !["chat", "responses"].includes(entry.mode) || name.startsWith("ft:")) continue;
  const { input_cost_per_token: input, output_cost_per_token: output } = entry;
  // A missing price must stay missing. As zero it would let everything through.
  if (typeof input !== "number" || typeof output !== "number") continue;
  const prices = (suffix = "") => {
    const cost = (key) => entry[`${key}${suffix}`] ?? entry[key];
    const cached = cost("cache_read_input_token_cost");
    const write = cost("cache_creation_input_token_cost");
    return {
      input: million(cost("input_cost_per_token")),
      output: million(cost("output_cost_per_token")),
      ...(cached === undefined ? {} : { cached: million(cached) }),
      ...(write === undefined ? {} : { cacheWrite: million(write) }),
    };
  };
  const step = Object.keys(entry)
    .map((key) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1])
    .find(Boolean);
  const model = name.startsWith(`${entry.litellm_provider}/`)
    ? name.slice(entry.litellm_provider.length + 1)
    : name;
  models[`${provider}/${model}`] = {
    ...prices(),
    ...(step ? { long: { over: Number(step) * 1000, ...prices(`_above_${step}k_tokens`) } } : {}),
  };
}
const sorted = Object.keys(models).sort();
if (sorted.length < 100) throw new Error(`Only ${sorted.length} prices found, so nothing is saved`);
const lines = sorted.map((name) => `    ${JSON.stringify(name)}: ${JSON.stringify(models[name])}`);
const asOf = new Date().toISOString().slice(0, 10);
const text = `{\n  "asOf": "${asOf}",\n  "models": {\n${lines.join(",\n")}\n  }\n}\n`;
await writeFile(new URL("../src/budget/prices.json", import.meta.url), text);
console.log(`${sorted.length} prices saved`);
