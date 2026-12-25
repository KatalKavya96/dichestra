import { anthropicAdapter, anthropicModels } from "./anthropic.js";
import { openAICompatibleAdapter, openAICompatibleModels } from "./openai-compatible.js";
import type { ListedModel, ModelAdapter } from "./types.js";

export const DEFAULT_PLANNER = "anthropic/claude-opus-5-6";

/**
 * Everything that differs between two vendors with the same protocol. It is data, so a new
 * vendor needs a form and not code. A new protocol needs an adapter.
 */
export interface Provider {
  /** The first part of a model's name, such as "deepseek" in "deepseek/deepseek-chat". */
  id: string;
  name: string;
  protocol: "openai" | "anthropic";
  baseURL: string;
  /** The environment variable that holds the key. The key itself is never saved. */
  keyVariable?: string | undefined;
}

const builtIn = (
  id: string,
  name: string,
  baseURL: string,
  keyVariable: string,
  protocol: Provider["protocol"] = "openai",
): Provider => ({ id, name, protocol, baseURL, keyVariable });

const QWEN_URL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";

export const BUILT_IN: Provider[] = [
  builtIn("anthropic", "Anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY", "anthropic"),
  builtIn("openai", "OpenAI", "https://api.openai.com/v1", "OPENAI_API_KEY"),
  builtIn("deepseek", "DeepSeek", "https://api.deepseek.com", "DEEPSEEK_API_KEY"),
  builtIn("xai", "xAI", "https://api.x.ai/v1", "XAI_API_KEY"),
  builtIn("qwen", "Qwen", QWEN_URL, "DASHSCOPE_API_KEY"),
  builtIn("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY"),
];

/** Whether this is the vendor itself, and not someone else's address. */
export const isBuiltIn = (provider: Provider) => BUILT_IN.includes(provider);

/**
 * A model's name in two parts. Only the first slash separates, because OpenRouter's model
 * names contain slashes too.
 */
export function splitName(name: string): { provider: string; model: string } {
  const slash = name.indexOf("/");
  const model = name.slice(slash + 1);
  if (slash < 1 || !model) {
    throw new Error(
      `"${name}" is not a model name. Use <provider>/<model>, or claude or codex for your sign-in there`,
    );
  }
  return { provider: name.slice(0, slash), model };
}

/**
 * The provider's own key, and never another one's. With DICHESTRA_ in front of the
 * variable's name, only Dichestra gets the key, and the agents do not.
 */
export function keyOf({ keyVariable }: Provider, env: NodeJS.ProcessEnv): string | undefined {
  return keyVariable && (env[`DICHESTRA_${keyVariable}`] || env[keyVariable]);
}

/** What is missing before the provider can be used, for the user. */
export function missingKey(provider: Provider, env: NodeJS.ProcessEnv): string | undefined {
  if (!provider.keyVariable || keyOf(provider, env)) return undefined;
  // Anthropic's SDK also finds the sign-in of `ant auth login`, which we cannot see here.
  if (provider.id === "anthropic") return undefined;
  return `Set ${provider.keyVariable} to use ${provider.name}, and start Dichestra again`;
}

function access(provider: Provider, env: NodeJS.ProcessEnv) {
  const missing = missingKey(provider, env);
  if (missing) throw new Error(missing);
  const key = keyOf(provider, env);
  if (provider.id === "anthropic" && isBuiltIn(provider)) return { apiKey: key };
  // Without a key the SDKs would look for their vendor's, and send it to this address.
  return { apiKey: key ?? "none", baseURL: provider.baseURL };
}

export function adapterFor(
  provider: Provider,
  model: string,
  env: NodeJS.ProcessEnv,
): ModelAdapter {
  const { apiKey, baseURL } = access(provider, env);
  const id = `${provider.id}/${model}`;
  return provider.protocol === "anthropic"
    ? anthropicAdapter({ id, model, apiKey, baseURL })
    : openAICompatibleAdapter({ id, model, apiKey, baseURL });
}

export async function modelsOf(
  provider: Provider,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ListedModel[]> {
  const options = access(provider, env);
  const list = provider.protocol === "anthropic" ? anthropicModels : openAICompatibleModels;
  return list(options, signal);
}
