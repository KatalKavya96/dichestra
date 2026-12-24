import type { Mutants, UnsafeCode } from "./measure.js";

/** How the results are put into words, for the terminal and the browser alike. */

/** Bandit also reports every import that could be misused. Those are not worth an agent's time. */
export const isSerious = ({ severity, confidence }: UnsafeCode) =>
  (severity === "high" || severity === "medium") && confidence !== "low";

export function score({ tested, killed, unclear }: Mutants): string {
  const counted = tested - unclear;
  if (counted === 0) return "There is no code in functions that could be changed as a test.";
  return `The tests notice ${killed} of ${counted} small changes to the code (${percent(killed, counted)}).`;
}

/** Never says 100% while something is missing. */
export const percent = (part: number, whole: number) => `${Math.floor((part / whole) * 100)}%`;

export const number = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
