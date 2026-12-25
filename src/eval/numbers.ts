/** No imports of Node here, because the interface uses this too. */

export interface Cell {
  task: string;
  lineup: string;
  attempt: number;
}

export interface CellResult extends Cell {
  /** `broken` says nothing about the line-up, such as a login that is missing. */
  result: "passed" | "failed" | "broken";
  reason: string;
  usd: number;
  durationMs: number;
}

export interface EvalSetup {
  tasks: { id: string; type: string }[];
  lineups: { id: string; about: string }[];
  repeat: number;
  budgetUsd: number;
}

export interface Judgement {
  task: string;
  lineups: [string, string];
  /** Null if the judge changed its mind with the order, or saw no difference. */
  winner: string | null;
  reasons: string[];
}

export interface Row {
  lineup: string;
  passed: number;
  /** Without the broken ones. */
  tried: number;
  broken: number;
  usd: number;
  /** What one solved task cost, failures included. Null if none was solved. */
  usdPerSolved: number | null;
  medianMs: number | null;
  byType: Record<string, { passed: number; tried: number }>;
}

export function summarize({ tasks, lineups }: EvalSetup, cells: CellResult[]): Row[] {
  const typeOf = new Map(tasks.map(({ id, type }) => [id, type]));
  return lineups
    .map(({ id }) => {
      const all = cells.filter(({ lineup }) => lineup === id);
      const tried = all.filter(({ result }) => result !== "broken");
      const passed = tried.filter(isPassed).length;
      const usd = tried.reduce((sum, cell) => sum + cell.usd, 0);
      const byType: Row["byType"] = {};
      for (const cell of tried) {
        const type = typeOf.get(cell.task) ?? "other";
        const entry = byType[type] ?? { passed: 0, tried: 0 };
        byType[type] = entry;
        entry.tried++;
        if (isPassed(cell)) entry.passed++;
      }
      const times = tried.map(({ durationMs }) => durationMs).sort((a, b) => a - b);
      return {
        ...{ lineup: id, passed, tried: tried.length, broken: all.length - tried.length },
        ...{ usd, byType, usdPerSolved: passed > 0 ? usd / passed : null },
        medianMs: times[Math.floor((times.length - 1) / 2)] ?? null,
      };
    })
    .sort((a, b) => share(b) - share(a) || (a.usdPerSolved ?? 0) - (b.usdPerSolved ?? 0));
}

const isPassed = ({ result }: CellResult) => result === "passed";
const share = ({ passed, tried }: { passed: number; tried: number }) =>
  tried > 0 ? passed / tried : -1;

/**
 * How likely a split at least this uneven is if both are equally good: like a coin that
 * lands on one side this often. Tasks that both solve or both miss say nothing about it.
 */
export function chance(wins: number, losses: number): number {
  const tosses = wins + losses;
  let ways = 0;
  let choose = 1;
  for (let heads = 0; heads <= Math.min(wins, losses); heads++) {
    ways += choose;
    choose = (choose * (tosses - heads)) / (heads + 1);
  }
  return Math.min(1, (2 * ways) / 2 ** tosses);
}

/** On how many tasks one line-up did better than the other, comparing like with like. */
export function duel(cells: CellResult[], a: string, b: string): { wins: number; losses: number } {
  const shares = (lineup: string) => {
    const tried = cells.filter((cell) => cell.lineup === lineup && cell.result !== "broken");
    return new Map(
      [...Map.groupBy(tried, ({ task }) => task)].map(([task, group]) => [
        task,
        group.filter(isPassed).length / group.length,
      ]),
    );
  };
  const [first, second] = [shares(a), shares(b)];
  let [wins, losses] = [0, 0];
  for (const [task, share] of first) {
    const other = second.get(task);
    if (other === undefined) continue;
    if (share > other) wins++;
    if (share < other) losses++;
  }
  return { wins, losses };
}

/** What the numbers say, and what they do not. */
export function conclude(rows: Row[], cells: CellResult[]): string {
  const [best, ...others] = rows.filter(({ tried }) => tried > 0);
  if (!best) return "No line-up could work, so there is nothing to compare.";
  if (best.passed === 0) return "No line-up solved anything.";
  const lines = others.map(({ lineup }) => {
    const { wins, losses } = duel(cells, best.lineup, lineup);
    if (wins + losses === 0) return `${best.lineup} and ${lineup} did equally well on every task.`;
    const sure = chance(wins, losses) < 0.05;
    return `${best.lineup} did better than ${lineup} on ${plural(wins, "task")} and worse on ${losses}. ${sure ? "That is unlikely to be luck." : "That can be luck."}`;
  });
  return lines.length > 0
    ? lines.join(" ")
    : `${best.lineup} solved ${best.passed} of ${best.tried}.`;
}

export const duration = (ms: number) =>
  ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`;

export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
