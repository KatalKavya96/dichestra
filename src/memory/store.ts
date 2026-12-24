import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export const TASK_STATUSES = ["pending", "in_progress", "blocked", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const MESSAGE_KINDS = ["request", "reply", "request_change", "fyi", "handoff"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export interface Task {
  id: number;
  title: string;
  owner: string;
  /** Paths this task may change. Empty means it was not limited. */
  owns: string[];
  status: TaskStatus;
  note: string;
  /** Goes up by one on every change. A writer must name the revision it read. */
  revision: number;
}

export interface Fact {
  id: number;
  content: string;
  /** Where to check it: a file, a commit, a command. */
  source: string;
  author: string;
  runId: string;
  supersedes: number | null;
}

export interface Message {
  id: number;
  from: string;
  kind: MessageKind;
  summary: string;
  refs: string[];
}

/** The write was refused because someone else changed the record first. */
export class ConflictError extends Error {}

/** The request itself is wrong, such as an id that does not exist. */
export class InvalidRequestError extends Error {}

/**
 * Shared memory for the agents of a project. Facts belong to the project and outlive
 * a run. Tasks and messages belong to one run.
 *
 * Only the harness process opens the database; agents reach it through the MCP server.
 */
export class MemoryStore {
  private readonly db: Database.Database;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000"); // two runs may share a project
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  createTask(runId: string, title: string, owner: string, owns: string[] = []): Task {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO task (run_id, title, owner, owns) VALUES (?, ?, ?, ?)")
      .run(runId, title, owner, JSON.stringify(owns));
    return this.getTask(runId, Number(lastInsertRowid));
  }

  listTasks(runId: string): Task[] {
    const rows = this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM task WHERE run_id = ? ORDER BY id`)
      .all(runId) as TaskRow[];
    return rows.map(toTask);
  }

  /** Changes a task only if nobody has changed it since the caller read it. */
  updateTask(
    runId: string,
    by: string,
    change: { id: number; revision: number; status: TaskStatus; note?: string | undefined },
  ): Task {
    const current = this.getTask(runId, change.id);
    if (current.owner !== by) {
      throw new InvalidRequestError(
        `Task ${change.id} belongs to ${current.owner}. Send ${current.owner} a message instead.`,
      );
    }
    // The revision is checked by the UPDATE itself, so no write can slip in between.
    const { changes } = this.db
      .prepare(
        `UPDATE task SET status = ?, note = ?, revision = revision + 1
         WHERE id = ? AND run_id = ? AND revision = ?`,
      )
      .run(change.status, change.note ?? current.note, change.id, runId, change.revision);
    if (changes === 0) {
      throw new ConflictError(
        `Task ${change.id} is at revision ${current.revision}, not ${change.revision}. Read the board again, then retry.`,
      );
    }
    return this.getTask(runId, change.id);
  }

  /** Facts are never edited. A correction is a new fact that supersedes the old one. */
  addFact(
    runId: string,
    author: string,
    fact: { content: string; source: string; supersedes?: number | undefined },
  ): Fact {
    const add = this.db.transaction((): Fact => {
      if (fact.supersedes !== undefined) {
        if (!this.db.prepare("SELECT 1 FROM fact WHERE id = ?").get(fact.supersedes)) {
          throw new InvalidRequestError(`There is no fact ${fact.supersedes}`);
        }
        const newer = this.db
          .prepare("SELECT id, content FROM fact WHERE supersedes = ?")
          .get(fact.supersedes) as { id: number; content: string } | undefined;
        if (newer) {
          throw new ConflictError(
            `Fact ${fact.supersedes} was already replaced by fact ${newer.id}: ${newer.content}`,
          );
        }
      }
      const { lastInsertRowid } = this.db
        .prepare(
          "INSERT INTO fact (run_id, author, content, source, supersedes) VALUES (?, ?, ?, ?, ?)",
        )
        .run(runId, author, fact.content, fact.source, fact.supersedes ?? null);
      this.db
        .prepare("INSERT INTO fact_search (rowid, content, source) VALUES (?, ?, ?)")
        .run(lastInsertRowid, fact.content, fact.source);
      return this.db
        .prepare(`SELECT ${FACT_COLUMNS} FROM fact WHERE id = ?`)
        .get(lastInsertRowid) as Fact;
    });
    return add.immediate();
  }

  /**
   * Finds current facts that contain any of the words, best match first. An empty
   * query returns the newest facts.
   */
  searchFacts(query: string, limit = 10): Fact[] {
    const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length === 0) {
      if (query.trim() !== "") return [];
      return this.db
        .prepare(`SELECT ${FACT_COLUMNS} FROM fact WHERE ${IS_CURRENT} ORDER BY id DESC LIMIT ?`)
        .all(limit) as Fact[];
    }
    // Each word is quoted, so nothing in the query is read as search syntax.
    const match = words.map((word) => `"${word}"`).join(" OR ");
    return this.db
      .prepare(
        `SELECT ${FACT_COLUMNS} FROM fact_search JOIN fact ON fact.id = fact_search.rowid
         WHERE fact_search MATCH ? AND ${IS_CURRENT} ORDER BY bm25(fact_search), fact.id DESC LIMIT ?`,
      )
      .all(match, limit) as Fact[];
  }

  sendMessage(
    runId: string,
    from: string,
    message: { to: string; kind: MessageKind; summary: string; refs?: string[] | undefined },
  ): number {
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO message (run_id, sender, recipient, kind, summary, refs) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        runId,
        from,
        message.to,
        message.kind,
        message.summary,
        JSON.stringify(message.refs ?? []),
      );
    return Number(lastInsertRowid);
  }

  /**
   * Messages to one thread after the given id. Reading changes nothing, so an agent
   * whose reply got lost can ask again and miss nothing.
   */
  readMessages(runId: string, to: string, after = 0): Message[] {
    const rows = this.db
      .prepare(
        `SELECT id, sender AS "from", kind, summary, refs FROM message
         WHERE run_id = ? AND recipient = ? AND id > ? ORDER BY id`,
      )
      .all(runId, to, after) as (Omit<Message, "refs"> & { refs: string })[];
    return rows.map((row) => ({ ...row, refs: JSON.parse(row.refs) as string[] }));
  }

  private getTask(runId: string, id: number): Task {
    const task = this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM task WHERE run_id = ? AND id = ?`)
      .get(runId, id) as TaskRow | undefined;
    if (!task) throw new InvalidRequestError(`There is no task ${id} in this run`);
    return toTask(task);
  }

  private migrate(): void {
    const upgrade = this.db.transaction(() => {
      const version = this.db.pragma("user_version", { simple: true }) as number;
      if (version > SCHEMA_VERSION) {
        throw new Error("This project's memory was written by a newer version of Dichestra");
      }
      if (version < 1) this.db.exec(SCHEMA_V1);
      if (version < 2) this.db.exec(SCHEMA_V2);
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    });
    upgrade.immediate();
  }
}

type TaskRow = Omit<Task, "owns"> & { owns: string };

function toTask(row: TaskRow): Task {
  return { ...row, owns: JSON.parse(row.owns) as string[] };
}

const TASK_COLUMNS = "id, title, owner, owns, status, note, revision";
const FACT_COLUMNS =
  "fact.id, fact.content, fact.source, fact.author, fact.run_id AS runId, fact.supersedes";
const IS_CURRENT = "NOT EXISTS (SELECT 1 FROM fact newer WHERE newer.supersedes = fact.id)";

const SCHEMA_VERSION = 2;
const SCHEMA_V1 = `
  CREATE TABLE task (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL,
    title TEXT NOT NULL,
    owner TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX task_run ON task (run_id);

  CREATE TABLE fact (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL,
    author TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    supersedes INTEGER UNIQUE REFERENCES fact (id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE VIRTUAL TABLE fact_search USING fts5(content, source, tokenize = 'porter unicode61');

  CREATE TABLE message (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    refs TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX message_inbox ON message (run_id, recipient, id);
`;

const SCHEMA_V2 = "ALTER TABLE task ADD COLUMN owns TEXT NOT NULL DEFAULT '[]'";
