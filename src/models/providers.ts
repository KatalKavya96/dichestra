import { anthropicAdapter } from "./anthropic.js";
import { openAICompatibleAdapter } from "./openai-compatible.js";
import type { ModelAdapter } from "./types.js";

export const DEFAULT_COORDINATOR = "anthropic/claude-opus-5-6";

/** Vendors that speak OpenAI's protocol differ only in data, so they need no code. */
export const OPENAI_COMPATIBLE: Record<string, { baseURL: string; keyVariable: string }> = {
  openai: { baseURL: "https://api.openai.com/v1", keyVariable: "OPENAI_API_KEY" },
  deepseek: { baseURL: "https://api.deepseek.com", keyVariable: "DEEPSEEK_API_KEY" },
  xai: { baseURL: "https://api.x.ai/v1", keyVariable: "XAI_API_KEY" },
  qwen: {
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    keyVariable: "DASHSCOPE_API_KEY",
  },
  openrouter: { baseURL: "https://openrouter.ai/api/v1", keyVariable: "OPENROUTER_API_KEY" },
};

/** The part before the first slash. */
export const providerOf = (model: string) => model.slice(0, Math.max(0, model.indexOf("/")));

/**
 * Creates the adapter for a name such as "deepseek/deepseek-chat". Only the first slash
 * separates, because OpenRouter model names contain slashes too.
 */
export function createModel(
  name: string,
  options: { baseURL?: string | undefined; env?: NodeJS.ProcessEnv } = {},
): ModelAdapter {
  const { baseURL, env = process.env } = options;
  const provider = providerOf(name);
  const slash = provider.length;
  const model = name.slice(slash + 1);
  if (slash < 1 || !model) {
    throw new Error(`"${name}" is not a model name. Use <provider>/<model>`);
  }

  // A vendor's key is only ever sent to that vendor. Another address, such as a local
  // Ollama, gets a key only if one was set for Dichestra itself.
  const ownKey = env.DICHESTRA_API_KEY ?? (baseURL ? "none" : undefined);

  if (provider === "anthropic") {
    return anthropicAdapter({ model, apiKey: ownKey, baseURL });
  }
  const vendor = OPENAI_COMPATIBLE[provider];
  if (!vendor) {
    const known = ["anthropic", ...Object.keys(OPENAI_COMPATIBLE)].join(", ");
    throw new Error(`Unknown provider "${provider}". Known providers: ${known}`);
  }
  const apiKey = ownKey ?? env[vendor.keyVariable];
  if (!apiKey) throw new Error(`Set ${vendor.keyVariable} or DICHESTRA_API_KEY to use ${name}`);
  return openAICompatibleAdapter({
    provider,
    model,
    baseURL: baseURL ?? vendor.baseURL,
    apiKey,
  });
}
