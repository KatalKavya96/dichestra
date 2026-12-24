import { z } from "zod";
import { runLoop } from "../coordinator/loop.js";
import { tool } from "../coordinator/repo-tools.js";
import type { ModelAdapter } from "../models/types.js";

/** A model on your own machine may first have to be loaded. */
const TIMEOUT_MS = 120_000;

/**
 * Finds out with one tiny task whether a model can do what every role needs: call a tool,
 * and go on with the answer. It uses the same loop as the real work, so passing means more
 * than a list of features would. Throws with the reason if it cannot.
 */
export async function probe(model: ModelAdapter): Promise<void> {
  let called = false;
  const ready = tool({
    name: "report_ready",
    description: "Report that you are ready.",
    input: z.strictObject({ word: z.literal("ready") }),
    run() {
      called = true;
      return "Received";
    },
  });
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    await runLoop({
      ...{ model, signal, tools: [ready], maxSteps: 4 },
      system: "This is a test of your connection. Do exactly what is asked, and nothing else.",
      prompt: 'Call the tool report_ready with the word "ready". After that, answer "Done".',
    });
  } catch (error) {
    if (signal.aborted) throw new Error(`${model.id} did not answer within two minutes`);
    throw error;
  }
  if (!called) {
    throw new Error(
      `${model.id} answers, but did not call a tool when asked to. It could not read your code`,
    );
  }
}
