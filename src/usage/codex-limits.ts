import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { PlanLimit } from "../agents/types.js";
import { asNumber, asObject, asString, type JsonObject } from "../json.js";
import { childEnv, startError } from "../process-group.js";
import type { Reading } from "./accounts.js";

/**
 * Asks Codex itself, through the interface that its editor extensions use. Codex handles
 * the sign-in, so we never touch its credentials.
 */
export async function readCodexLimits(binary = "codex", signal: AbortSignal): Promise<Reading> {
  const child = spawn(binary, ["app-server"], {
    ...{ env: childEnv(), detached: true, stdio: ["pipe", "pipe", "ignore"] },
  });
  const stop = () => {
    // Codex is started through a wrapper, so the whole group has to go.
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {} // it has already ended
  };
  signal.addEventListener("abort", stop, { once: true });
  child.stdin.on("error", () => {}); // it ended early, which the loop below notices
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(startError(binary, error))));
  });

  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const talk = async (): Promise<Reading> => {
    const clientInfo = { name: "dichestra", title: "Dichestra", version: "0.6.0" };
    send({ id: 0, method: "initialize", params: { clientInfo } });
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, result, error } = parse(line);
      if (error) throw new Error(explain(asString(asObject(error).message)));
      if (id === 0) {
        send({ method: "initialized" });
        send({ id: 1, method: "account/rateLimits/read" });
      } else if (id === 1) {
        return { figures: limitsFrom(asObject(result)), asOf: new Date().toISOString() };
      }
    }
    throw new Error(signal.aborted ? "Codex did not answer in time" : "Codex gave no answer");
  };

  try {
    return await Promise.race([talk(), failed]);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

function explain(message: string): string {
  return message.includes("authentication required")
    ? "Codex knows plan limits only when it is signed in with a ChatGPT plan, and it is not"
    : `Codex says: ${message}`;
}

function parse(line: string): JsonObject {
  try {
    return asObject(JSON.parse(line));
  } catch {
    return {};
  }
}

function limitsFrom(result: JsonObject): PlanLimit[] {
  // One entry for each kind of use that has limits of its own. Older versions have only one.
  const all = Object.values(asObject(result.rateLimitsByLimitId));
  const snapshots = all.length > 0 ? all : [result.rateLimits];
  return snapshots.flatMap((raw) => {
    const { limitName, primary, secondary } = asObject(raw);
    return [primary, secondary].flatMap((window): PlanLimit[] => {
      const { usedPercent, windowDurationMins, resetsAt } = asObject(window);
      if (typeof usedPercent !== "number") return [];
      const name = [windowName(asNumber(windowDurationMins)), asString(limitName)];
      return [
        {
          name: name.filter(Boolean).join(", "),
          usedPercent,
          resetsAt: typeof resetsAt === "number" ? new Date(resetsAt * 1000).toISOString() : null,
        },
      ];
    });
  });
}

function windowName(minutes: number): string {
  if (minutes === 7 * 24 * 60) return "Weekly limit";
  if (minutes >= 24 * 60) return `${Math.round(minutes / (24 * 60))}-day limit`;
  return minutes > 0 ? `${Math.round(minutes / 60)}-hour limit` : "Limit";
}
