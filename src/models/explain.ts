import { z } from "zod";
import { redact } from "../redact.js";

/**
 * A failed call to a model or a form that is not right, in words for the user. The SDKs say only "Connection error" when
 * they reach nobody, and vendors like to repeat a part of a wrong key.
 */
export function explain(error: unknown): string {
  if (error instanceof z.ZodError) {
    return [...new Set(error.issues.map(({ message }) => message))].join(". ");
  }
  if (!(error instanceof Error)) return redact(String(error));
  if (/^Connection error/.test(error.message)) {
    const causes = new Set<string>();
    for (let cause = error.cause; cause instanceof Error; cause = cause.cause) {
      const { code } = cause as NodeJS.ErrnoException;
      causes.add(code ? `${code}` : cause.message);
    }
    return `Nobody answers at this address (${[...causes].at(-1) ?? "no connection"})`;
  }
  return redact(error.message);
}
