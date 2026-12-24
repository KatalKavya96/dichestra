import type { Account, Reading } from "./accounts.js";

/** Vendors update these numbers every few minutes at best, and limit how often one may ask. */
const FRESH_MS = 5 * 60_000;
/** A failure may be over soon. */
const RETRY_MS = 30_000;
const TIMEOUT_MS = 20_000;

export type AccountAnswer = Reading | { missing: string };

/** Asks vendors only when someone looks, and shares one answer between all who do. */
export class AccountReader {
  private readonly answers = new Map<string, { until: number; answer: Promise<AccountAnswer> }>();

  /** Which accounts there are changes with the team. */
  constructor(private readonly accounts: () => Account[]) {}

  list(): Pick<Account, "id" | "name" | "page">[] {
    return this.accounts().map(({ id, name, page }) => ({ id, name, ...(page ? { page } : {}) }));
  }

  read(id: string): Promise<AccountAnswer> {
    const account = this.accounts().find((candidate) => candidate.id === id);
    if (!account) return Promise.resolve({ missing: "There is no such account" });
    const known = this.answers.get(id);
    if (known && known.until > Date.now()) return known.answer;
    const fresh = {
      // What Claude Code reported is already here, so there is nobody to spare.
      until: Date.now() + (id === "claude-code" ? 0 : FRESH_MS),
      answer: account
        .read(AbortSignal.timeout(TIMEOUT_MS))
        .catch((error: unknown): AccountAnswer => {
          fresh.until = Math.min(fresh.until, Date.now() + RETRY_MS);
          return { missing: error instanceof Error ? error.message : String(error) };
        }),
    };
    this.answers.set(id, fresh);
    return fresh.answer;
  }
}
