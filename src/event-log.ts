import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactDeep } from "./redact.js";

export interface LogEntry {
  /** Position in the run. Timestamps can tie, so this is what gives a run its order. */
  seq: number;
  at: string;
  /** The thread the event belongs to, or null for the run itself. */
  thread: string | null;
  type: string;
  data: unknown;
  /** The vendor's original event, kept so a parsing mistake never loses information. */
  raw?: unknown;
}

/**
 * Append-only record of a run, one JSON object per line. Writes are synchronous so
 * that entries from parallel agents never interleave and survive a crash of ours.
 * Likely secrets are removed first.
 */
export class EventLog {
  constructor(
    readonly file: string,
    private readonly onAppend?: (entry: LogEntry) => void,
    /** Where to go on counting when an earlier log is continued. */
    private seq = 0,
  ) {
    mkdirSync(path.dirname(file), { recursive: true });
  }

  append(thread: string | null, type: string, data: unknown, raw?: unknown): void {
    const entry: LogEntry = { seq: this.seq++, at: new Date().toISOString(), thread, type, data };
    if (raw !== undefined) entry.raw = raw;
    const safe = redactDeep(entry) as LogEntry;
    appendFileSync(this.file, `${JSON.stringify(safe)}\n`);
    this.onAppend?.(safe);
  }
}
