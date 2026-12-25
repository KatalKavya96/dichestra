import { z } from "zod";
import type { Agent } from "../agents/types.js";
import { covers, normalizePath } from "../ownership.js";
import type { ThreadSpec } from "../run.js";

export const MAX_TASKS = 4;
const MAX_TASKS_PER_AGENT = 2;

export interface PlannedTask {
  id: string;
  agent: string;
  title: string;
  goal: string;
  owns: string[];
  done_when: string;
  difficulty?: "easy" | "normal" | undefined;
}

export interface Plan {
  summary: string;
  tasks: PlannedTask[];
}

const difficulty = z
  .enum(["easy", "normal"])
  .describe(
    "easy: small, clear, and quick to check, so a cheaper model does it. When in doubt, normal",
  );

/** With `easy`, the plan also says which tasks a cheaper model can do. */
export function planSchema(agents: string[], easy = false) {
  return z.strictObject({
    summary: z.string().min(1).describe("The approach, in one to three sentences"),
    tasks: z
      .array(
        z.strictObject({
          id: z
            .string()
            .regex(/^[a-z][a-z0-9-]{0,29}$/)
            .describe("Short name for the task, such as api or api-tests"),
          agent: z.enum(agents),
          title: z.string().min(1).max(120),
          goal: z
            .string()
            .min(1)
            .describe("Everything the agent needs to know. It cannot see this conversation."),
          owns: z
            .array(z.string().min(1))
            .min(1)
            .describe("Files and directories only this task may change. No patterns."),
          done_when: z.string().min(1).describe("How the agent can check that it is finished"),
          ...((easy ? { difficulty } : {}) as { difficulty?: typeof difficulty }),
        }),
      )
      .min(1)
      .max(MAX_TASKS),
  });
}

/** Checks what a schema cannot. Returns the plan with clean paths, or what to fix. */
export function checkPlan(plan: Plan): { plan: Plan } | { problems: string[] } {
  const problems: string[] = [];
  const tasks = plan.tasks.map((task) => ({
    ...task,
    owns: task.owns.flatMap((path) => {
      const clean = normalizePath(path);
      if (clean === null) {
        problems.push(`${task.id}: "${path}" must be a plain path inside the repository`);
      }
      return clean ?? [];
    }),
  }));

  const perAgent = new Map<string, number>();
  tasks.forEach((task, index) => {
    if (task.id === "coordinator" || task.id === "integration") {
      problems.push(`The id "${task.id}" is taken`);
    }
    const count = (perAgent.get(task.agent) ?? 0) + 1;
    perAgent.set(task.agent, count);
    if (count === MAX_TASKS_PER_AGENT + 1) {
      problems.push(`${task.agent} has more than ${MAX_TASKS_PER_AGENT} tasks`);
    }
    for (const other of tasks.slice(index + 1)) {
      if (task.id === other.id) problems.push(`Two tasks are named ${task.id}`);
      for (const a of task.owns) {
        for (const b of other.owns) {
          if (covers(a, b) || covers(b, a)) {
            problems.push(`${task.id} and ${other.id} both own ${covers(a, b) ? b : a}`);
          }
        }
      }
    }
  });
  return problems.length > 0 ? { problems } : { plan: { ...plan, tasks } };
}

/** Who does a task, and with which of the agent's models. */
export function threadFor(task: PlannedTask, agents: Record<string, Agent>): ThreadSpec {
  const { id, title, owns, difficulty } = task;
  const { adapter, model, easyModel } = agents[task.agent] as Agent;
  const thread = { id, title, owns, adapter, prompt: taskPrompt(task) };
  // The cheaper model gets one try. If that is not good enough, the usual one corrects it.
  return difficulty === "easy" && easyModel
    ? { ...thread, model: easyModel, fixer: { adapter, model } }
    : { ...thread, model };
}

/** The prompt an agent gets for its task. */
export function taskPrompt({ goal, done_when }: PlannedTask): string {
  return `${goal}\n\nYou are finished when: ${done_when}`;
}
