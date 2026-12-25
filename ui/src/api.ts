import type { LogEntry } from "../../src/event-log.js";
import type { ListedModel } from "../../src/models/types.js";
import type { NewProvider, ProviderStore } from "../../src/team/provider-store.js";
import type { Team, TeamChange } from "../../src/team/team.js";
import type { Account } from "../../src/usage/accounts.js";
import type { AccountAnswer } from "../../src/usage/reader.js";
import type { HubEntry, PlanDecision } from "./model.js";

const TOKEN_KEY = "dichestra-token";

/** Takes the secret out of the address bar, where it could end up in a screenshot. */
function takeToken(): string {
  const fromLink = location.hash.slice(1);
  if (fromLink) {
    sessionStorage.setItem(TOKEN_KEY, fromLink);
    history.replaceState(null, "", location.pathname);
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? "";
}

const token = takeToken();

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(`/api/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({ error: response.statusText }));
  throw new ApiError(response.status, error);
}

export interface Project {
  name: string;
}

/** Who does what, and which providers there are. */
export type TeamView = ReturnType<Team["view"]> & {
  providers: ReturnType<ProviderStore["list"]>;
};

/** What an eval would do. */
export interface EvalPlan {
  tasks: string[];
  lineups: string[];
  repeat: number;
  budgetUsd: number;
}

export const api = {
  project: async (): Promise<Project> => (await request("GET", "project")).json(),
  team: async (): Promise<TeamView> => (await request("GET", "team")).json(),
  changeTeam: async (change: TeamChange): Promise<TeamView> =>
    (await request("POST", "team", change)).json(),
  addProvider: async (provider: NewProvider, untested: boolean): Promise<TeamView> =>
    (await request("POST", "providers", { provider, untested })).json(),
  removeProvider: async (id: string): Promise<TeamView> =>
    (await request("DELETE", `providers/${id}`)).json(),
  models: async (providerId: string): Promise<ListedModel[]> =>
    (await request("GET", `providers/${providerId}/models`)).json(),
  startGoal: (goal: string) => request("POST", "goals", { goal }),
  evals: async (): Promise<EvalPlan> => (await request("GET", "evals")).json(),
  startEval: () => request("POST", "evals"),
  startAudit: (paths: string[]) => request("POST", "audits", { paths }),
  decidePlan: (runId: string, number: number, decision: PlanDecision) =>
    request("POST", `runs/${runId}/plan`, { number, decision }),
  accept: (runId: string, commit: string) => request("POST", `runs/${runId}/accept`, { commit }),
  cancel: (runId: string) => request("POST", `runs/${runId}/cancel`),
  diff: async (runId: string, thread: string, signal: AbortSignal) =>
    (await request("GET", `runs/${runId}/diff?thread=${thread}`, undefined, signal)).text(),
  /** A log entry with its prompt, output and original event, which the stream leaves out. */
  entry: async (runId: string, seq: number): Promise<LogEntry> =>
    (await request("GET", `runs/${runId}/entry?seq=${seq}`)).json(),
  accounts: async (): Promise<Pick<Account, "id" | "name" | "page">[]> =>
    (await request("GET", "accounts")).json(),
  account: async (id: string): Promise<AccountAnswer> =>
    (await request("GET", `accounts/${id}`)).json(),
  layout: async () => (await request("GET", "layout")).json(),
  saveLayout: (layout: object) => request("PUT", "layout", layout),
};

export interface StreamHandlers {
  /** The server restarted, so everything it sent before has to go. */
  onReset: () => void;
  onEntries: (entries: HubEntry[]) => void;
  onStatus: (status: "live" | "reconnecting" | "refused") => void;
}

/**
 * Follows the log for as long as the page is open. It remembers how far it got, so after a
 * lost connection it goes on from there without gaps or repeats.
 */
export async function followEvents({ onReset, onEntries, onStatus }: StreamHandlers) {
  let boot = "";
  let position = 0;
  let failures = 0;
  while (true) {
    try {
      const { body } = await request("GET", `events?boot=${boot}&after=${position}`);
      if (!body) throw new Error("No stream");
      let greeted = false;
      for await (const lines of readLines(body)) {
        const messages = lines.filter(Boolean).map((line) => JSON.parse(line));
        if (!greeted && messages.length > 0) {
          const hello = messages.shift() as { boot: string; position: number };
          if (hello.boot !== boot) onReset();
          ({ boot, position } = hello);
          greeted = true;
          failures = 0;
          onStatus("live");
        }
        position += messages.length;
        if (messages.length > 0) onEntries(messages);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onStatus("refused");
        return;
      }
    }
    onStatus("reconnecting");
    await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** failures++, 10_000)));
  }
}

async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string[]> {
  const reader = body.getReader();
  // One decoder for the whole stream, because a character can be split between two chunks.
  const decoder = new TextDecoder();
  let rest = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    yield lines;
  }
}
