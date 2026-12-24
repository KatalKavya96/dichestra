import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { PlanLimit } from "../agents/types.js";
import { asArray, asNumber, asObject, asString } from "../json.js";
import { OPENAI_COMPATIBLE } from "../models/providers.js";
import { readCodexLimits } from "./codex-limits.js";

/** One number the way the vendor counts it. */
export type Figure = PlanLimit | { name: string; amount: number; currency: string };

export interface Reading {
  figures: Figure[];
  /** Up to when the vendor's numbers go, as an ISO time. */
  asOf: string;
}

/**
 * The user's account with one vendor. It covers everything they do there, also outside
 * Dichestra, so it never matches what a run used and must not be mixed with it.
 */
export interface Account {
  id: string;
  name: string;
  /** Where the vendor shows this itself. */
  page?: string;
  /** Throws if the vendor has no answer. The message is shown to the user. */
  read: (signal: AbortSignal) => Promise<Reading>;
}

export interface AccountOptions {
  /** The coordinator's provider, such as "anthropic". */
  provider: string;
  /** Set if its API is at another address. The vendor then knows nothing about it. */
  customAddress?: boolean;
  codexBinary?: string | undefined;
  /** The limits Claude Code reported most recently, if it ever did. */
  claudeLimits: () => Reading | undefined;
  env?: NodeJS.ProcessEnv;
  /** Other addresses for the vendors' APIs, for tests. */
  addresses?: Record<string, string>;
}

const PAGES: Record<string, { name: string; page: string }> = {
  anthropic: { name: "Anthropic API", page: "https://platform.claude.com/spending/cost" },
  openai: { name: "OpenAI API", page: "https://platform.openai.com/usage" },
  deepseek: { name: "DeepSeek", page: "https://platform.deepseek.com/usage" },
  xai: { name: "xAI", page: "https://console.x.ai" },
  qwen: { name: "Qwen", page: "https://modelstudio.console.alibabacloud.com" },
  openrouter: { name: "OpenRouter", page: "https://openrouter.ai/activity" },
};

/** The products in use, each with the one official way it has to say what was used. */
export function accountsFor(options: AccountOptions): Account[] {
  const { provider, customAddress, codexBinary, claudeLimits, env = process.env } = options;
  const known = PAGES[provider];
  const coordinator: Account =
    known && !customAddress
      ? { id: provider, ...known, read: vendorReader(provider, env, options.addresses ?? {}) }
      : {
          ...{ id: provider, name: "Coordinator" },
          read: () => unavailable("It runs at an address of your own, so no vendor counts its use"),
        };
  return [
    {
      ...{ id: "claude-code", name: "Claude Code", page: "https://claude.ai/settings/usage" },
      async read() {
        const reading = claudeLimits();
        if (reading) return reading;
        return unavailable(
          "Claude Code reports plan limits only while it works, and only when signed in with a plan. It has not reported any yet",
        );
      },
    },
    {
      ...{ id: "codex", name: "Codex", page: "https://chatgpt.com/settings/usage" },
      read: (signal) => readCodexLimits(codexBinary, signal),
    },
    coordinator,
  ];
}

function unavailable(reason: string): Promise<never> {
  return Promise.reject(new Error(reason));
}

function vendorReader(
  provider: string,
  env: NodeJS.ProcessEnv,
  addresses: Record<string, string>,
): Account["read"] {
  const vendor = OPENAI_COMPATIBLE[provider];
  const address = addresses[provider];
  switch (provider) {
    case "anthropic": {
      const key = env.ANTHROPIC_ADMIN_KEY;
      if (!key) return () => needsAdminKey("ANTHROPIC_ADMIN_KEY");
      return (signal) => anthropicCost(key, address ?? "https://api.anthropic.com", signal);
    }
    case "openai": {
      const key = env.OPENAI_ADMIN_KEY;
      if (!key) return () => needsAdminKey("OPENAI_ADMIN_KEY");
      return (signal) => openaiCost(key, address ?? "https://api.openai.com/v1", signal);
    }
    case "deepseek":
    case "openrouter": {
      const base = address ?? vendor?.baseURL;
      const key = env.DICHESTRA_API_KEY ?? env[vendor?.keyVariable ?? ""];
      return async (signal) => {
        const get = async (path: string) => {
          const headers = { authorization: `Bearer ${key}` };
          const response = await fetch(`${base}${path}`, { headers, signal, redirect: "error" });
          if (!response.ok) throw new Error(`The vendor answered with status ${response.status}`);
          return asObject(await response.json());
        };
        const figures =
          provider === "deepseek"
            ? deepseekBalance(await get("/user/balance"))
            : openrouterUse(await get("/key"));
        return { figures, asOf: new Date().toISOString() };
      };
    }
    default:
      return () => unavailable("This vendor has no official way to ask for it");
  }
}

function needsAdminKey(name: string): Promise<never> {
  return unavailable(
    `Only an organization's admin key can read this. Set ${name} to see it here. Agents never get that key`,
  );
}

const startOfMonth = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth()));
};

async function anthropicCost(
  apiKey: string,
  baseURL: string,
  signal: AbortSignal,
): Promise<Reading> {
  // The address is always given, so that ANTHROPIC_BASE_URL cannot send this key elsewhere.
  const client = new Anthropic({ apiKey, baseURL });
  const page = await client.beta.organization.analytics.cost.list(
    { starting_at: startOfMonth().toISOString() },
    { signal },
  );
  if (!page.data_refreshed_at) return unavailable("There is no data for this month yet");
  // Without a grouping there is one row for the whole month, in cents.
  const cents = page.data.reduce((sum, { cost }) => sum + Number(cost.amount), 0);
  return {
    figures: [{ name: "Spent this month", amount: cents / 100, currency: "USD" }],
    asOf: page.data_refreshed_at,
  };
}

async function openaiCost(
  adminAPIKey: string,
  baseURL: string,
  signal: AbortSignal,
): Promise<Reading> {
  const client = new OpenAI({ adminAPIKey, apiKey: null, baseURL });
  const { data } = await client.admin.organization.usage.costs(
    { start_time: startOfMonth().getTime() / 1000, limit: 31 },
    { signal },
  );
  const amount = data
    .flatMap(({ results }) => results)
    .reduce((sum, item) => {
      if (item.object !== "organization.costs.result") return sum;
      return sum + (item.amount?.value ?? 0);
    }, 0);
  return {
    figures: [{ name: "Spent this month", amount, currency: "USD" }],
    asOf: new Date().toISOString(),
  };
}

function deepseekBalance(body: Record<string, unknown>): Figure[] {
  return asArray(body.balance_infos).map((raw) => {
    const { currency, total_balance } = asObject(raw);
    return { name: "Balance left", amount: Number(total_balance), currency: asString(currency) };
  });
}

function openrouterUse(body: Record<string, unknown>): Figure[] {
  const data = asObject(body.data);
  const usd = (name: string, amount: number) => ({ name, amount, currency: "USD" });
  const figures: Figure[] = [usd("Spent this month with this key", asNumber(data.usage_monthly))];
  if (typeof data.limit_remaining === "number") {
    figures.push(usd("Left on this key's limit", data.limit_remaining));
  }
  return figures;
}
