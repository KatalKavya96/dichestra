import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Agent } from "../agents/types.js";
import { STATE_DIR } from "../worktree.js";

const skillSchema = z.object({
  /** The id of the agent. */
  agent: z.string(),
  /** Null for the agent's own default. */
  model: z.string().nullable(),
  type: z.string(),
  passed: z.number(),
  tried: z.number(),
  at: z.string(),
});
/** How often an agent alone solved one kind of task in this project. */
export type Skill = z.infer<typeof skillSchema>;

const fileOf = (repo: string) => path.join(repo, STATE_DIR, "skills.json");

export async function loadSkills(repo: string): Promise<Skill[]> {
  // It can be measured again, so a broken file is not worth stopping for.
  try {
    return z.array(skillSchema).parse(JSON.parse(await readFile(fileOf(repo), "utf8")));
  } catch {
    return [];
  }
}

/** A new measurement replaces the old one, because tasks and agents change. */
export async function saveSkills(repo: string, news: Skill[]): Promise<void> {
  const key = ({ agent, model, type }: Skill) => JSON.stringify([agent, model, type]);
  const replaced = new Set(news.map(key));
  const kept = (await loadSkills(repo)).filter((skill) => !replaced.has(key(skill)));
  await writeFile(fileOf(repo), `${JSON.stringify([...kept, ...news], null, 2)}\n`);
}

/** For the coordinator, which decides who gets what. Only for agents with the same model. */
export function skillLines(skills: Skill[], agents: Record<string, Agent>): string[] {
  return Object.entries(agents).flatMap(([id, { model }]) => {
    const own = skills.filter(
      (skill) => skill.agent === id && skill.model === (model ?? null) && skill.tried > 0,
    );
    if (own.length === 0) return [];
    const parts = own.map(({ type, passed, tried }) => `${type} ${passed} of ${tried}`);
    return [`- ${id}: ${parts.join(", ")}`];
  });
}
