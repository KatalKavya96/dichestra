import path from "node:path";
import { runWithHandoff } from "../agents/handoff.js";
import type { AgentOutcome, AgentStatus, RunAgentOptions } from "../agents/process.js";
import type { Agent, AgentEvent, AgentLimits, Usage } from "../agents/types.js";
import { BudgetSpent } from "../budget/budget.js";
import type { Spending } from "../budget/spending.js";
import type { EventLog } from "../event-log.js";
import { git } from "../git.js";
import { explain } from "../models/explain.js";
import type { RunReport, RunSession, ThreadReport, ThreadSpec } from "../run.js";
import {
  addCheckout,
  commitTree,
  mergeTrees,
  removeCheckout,
  STATE_DIR,
  sameFiles,
  showCommit,
  snapshot,
} from "../worktree.js";
import { type CheckConfig, type CheckResult, loadCheckConfig, runCheck } from "./checks.js";
import { type Finding, nameOf, type Reviewer, review, section } from "./review.js";

/** How often a change goes back to be fixed before it is given up. */
const MAX_FIXES = 2;

export type PipelineEvent =
  | { type: "check"; ok: boolean; command: string; output: string; durationMs: number }
  /** What showed that the work does what it is for. */
  | { type: "proof"; ok: boolean; text: string; durationMs: number }
  | { type: "review"; reviewer: string; findings: Finding[] }
  | { type: "conflict"; files: string[] }
  | { type: "work_started"; kind: ExtraWork["kind"]; agent: string; prompt: string }
  | ({ type: "work_finished" } & Omit<ExtraWork, "thread">)
  | { type: "verdict"; status: Verdict["status"]; reason: string };

export interface Verdict {
  id: string;
  /** `unchanged` threads had nothing to merge. */
  status: "merged" | "rejected" | "unchanged";
  /** Why it was not merged. Empty if it was. */
  reason: string;
  /** What the last review said, including minor points on merged work. */
  findings: Finding[];
  /** Set when an agent had to change this work to make it fit with the rest. */
  adaptedBy?: string;
}

/** What an agent did after the first run: fixing, reviewing or adapting. */
export interface ExtraWork {
  thread: string;
  kind: "fix" | "review" | "adapt";
  agent: string;
  status: AgentStatus;
  usage: Usage | null;
  costUsd: number | null;
}

export interface MergeReport {
  verdicts: Verdict[];
  extraWork: ExtraWork[];
  /** False if the project has no check configured. */
  checked: boolean;
  /** The merged work, if there is any. */
  result?: { branch: string; commit: string; files: string[] };
}

export interface PipelineOptions {
  repo: string;
  baseCommit: string;
  session: RunSession;
  /** Reviews are given to these, unless there is a reviewer. */
  agents: Agent[];
  /** Reviews everything, except work of its own. */
  reviewer?: Reviewer | undefined;
  /** Steps in when a reviewer fails, so that good work is not lost over it. */
  backupReviewer?: Reviewer | undefined;
  limits: AgentLimits;
  spending?: Spending | undefined;
  signal?: AbortSignal | undefined;
  /** Asked once the check has passed. Work that cannot be proven goes back, like a failed check. */
  prove?: (thread: string, commit: string) => Promise<{ ok: boolean; text: string }>;
  onEvent?: ((thread: string, event: AgentEvent | PipelineEvent) => void) | undefined;
}

interface Change {
  id: string;
  author: Agent;
  task: string;
  /** Where the author works. */
  workspace: string;
  /** What the change is compared to. */
  base: string;
  commit: string;
  message: string;
  needsReview: boolean;
  /** Counted as this kind of work when the author has to fix something. */
  kind: "fix" | "adapt";
}

/** Thrown to give up on one change. The message is shown to the user. */
class Rejected extends Error {
  constructor(
    message: string,
    readonly findings: Finding[] = [],
  ) {
    super(message);
  }
}

/**
 * Takes the agents' changes from "finished" to one branch that works as a whole. Every
 * state is a commit that is never edited, so what was checked is what gets merged. Any
 * doubt, such as a missing review or a check that could not run, means not merged.
 */
export class Pipeline {
  private readonly extraWork: ExtraWork[] = [];

  private constructor(
    private readonly options: PipelineOptions,
    readonly config: CheckConfig | undefined,
  ) {}

  /**
   * Runs the check on the base commit before any agent costs money. If it fails there,
   * a later failure would say nothing about the agents' work.
   */
  static async open(options: PipelineOptions): Promise<Pipeline> {
    const config = await loadCheckConfig(options.repo, options.baseCommit);
    const pipeline = new Pipeline(options, config);
    if (config) {
      const check = await pipeline.withCheckout("integration.check", (dir) =>
        pipeline.check("integration", dir, options.baseCommit),
      );
      if (check && !check.ok) {
        throw new Error(
          `The check already fails before any change, so it cannot judge the agents' work. Fix it first, or use --no-merge.\n\n$ ${check.command}\n${check.output}`,
        );
      }
    }
    return pipeline;
  }

  /** Added to each agent's prompt, so that it knows how its work will be judged. */
  get promptNote(): string {
    return this.config
      ? `Your change is merged only if \`${this.config.check}\` passes and an independent review finds no serious problem.`
      : "Your change is merged only if an independent review finds no serious problem.";
  }

  async merge(threads: ThreadSpec[], report: RunReport): Promise<MergeReport> {
    const gated = await Promise.all(
      report.threads.map(async (thread, index) => {
        const spec = threads[index] as ThreadSpec;
        return { spec, ...(await this.gateThread(spec, thread)) };
      }),
    );

    // One at a time, so that a failure points to the change that caused it.
    const { repo, baseCommit, session } = this.options;
    let head = baseCommit;
    const verdicts: Verdict[] = [];
    for (const { spec, commit, verdict } of gated) {
      let final = verdict;
      if (commit) {
        try {
          const added = await this.addToIntegration(spec, commit, head);
          head = added.commit;
          final = { ...verdict, ...added.verdict };
        } catch (error) {
          final = { ...verdict, ...rejection(error) };
        }
      }
      verdicts.push(final);
      const { status, reason } = final;
      this.emit(spec.id, { type: "verdict", status, reason });
    }

    const merged: MergeReport = {
      verdicts,
      extraWork: this.extraWork,
      checked: this.config !== undefined,
    };
    if (head !== baseCommit) {
      const branch = `dx/${session.runId}/integration`;
      await git(repo, ["branch", "--no-track", branch, head]);
      const names = await git(repo, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        baseCommit,
        head,
      ]);
      merged.result = { branch, commit: head, files: names.split("\0").filter(Boolean) };
    }
    session.log.append(null, "merge_finished", merged);
    return merged;
  }

  /** Checks and reviews one thread's change by itself. Threads go through this in parallel. */
  private async gateThread(
    spec: ThreadSpec,
    thread: ThreadReport,
  ): Promise<{ verdict: Verdict; commit?: string }> {
    const { id } = spec;
    const { baseCommit } = this.options;
    try {
      if (thread.status !== "completed") {
        throw new Rejected(`The agent did not finish: ${thread.text.split("\n")[0]}`);
      }
      const message = spec.title ?? spec.prompt.trim().split("\n")[0]?.slice(0, 72) ?? id;
      const workspace = thread.worktree.path;
      const commit = await snapshot(workspace, baseCommit, message);
      if (await sameFiles(workspace, baseCommit, commit)) {
        return { verdict: { id, status: "unchanged", reason: "", findings: [] } };
      }
      const passed = await this.gate({
        id,
        author: authorOf(spec, thread),
        task: spec.prompt,
        workspace,
        base: baseCommit,
        commit,
        message,
        needsReview: true,
        kind: "fix",
      });
      return {
        verdict: { id, status: "merged", reason: "", findings: passed.findings },
        commit: passed.commit,
      };
    } catch (error) {
      return { verdict: { id, ...rejection(error) } };
    }
  }

  /** Merges one approved change onto `head`. If they do not fit, an agent adapts it. */
  private async addToIntegration(
    spec: ThreadSpec,
    commit: string,
    head: string,
  ): Promise<{ commit: string; verdict: Partial<Verdict> }> {
    const { repo, baseCommit, signal } = this.options;
    signal?.throwIfAborted();
    if (head === baseCommit) return { commit, verdict: {} }; // already checked as it is

    const { tree, conflicts } = await mergeTrees(repo, head, commit);
    const message = (await git(repo, ["log", "-1", "--format=%B", commit])).trim();
    const merged = await commitTree(repo, tree, head, message);

    return this.withCheckout("integration", async (workspace) => {
      const change: Change = {
        id: spec.id,
        // Someone who did not write this side looks at the collision with fresh eyes.
        author: this.otherThan(spec.adapter.id),
        task: spec.prompt,
        workspace,
        base: head,
        commit: merged,
        message,
        // A clean merge of reviewed work only has to pass the check.
        needsReview: false,
        kind: "adapt",
      };
      if (conflicts.length > 0) {
        this.emit(spec.id, { type: "conflict", files: conflicts });
        await showCommit(workspace, merged);
        await this.work(change, conflictPrompt(spec.prompt, conflicts));
        change.commit = await snapshot(workspace, head, message);
        change.needsReview = true;
        const unresolved = await this.filesWithMarkers(change.commit, conflicts);
        if (unresolved.length > 0) {
          throw new Rejected(`Merge conflict left in ${unresolved.join(", ")}`);
        }
      }
      const passed = await this.gate(change);
      if (passed.commit === merged) return { commit: merged, verdict: {} };
      return {
        commit: passed.commit,
        verdict: { findings: passed.findings, adaptedBy: change.author.adapter.label },
      };
    });
  }

  /** Runs a change through the check and the review until it passes both, or gives up. */
  private async gate(change: Change): Promise<{ commit: string; findings: Finding[] }> {
    const { id, workspace, base, message } = change;
    let { commit, needsReview } = change;
    let findings: Finding[] = [];
    let previous: { findings: Finding[]; reply: string } | undefined;

    return this.withCheckout(`${id}.check`, async (checkout) => {
      for (let round = 0; ; round++) {
        let feedback: string;
        let problem: string;
        const check = await this.check(id, checkout, commit);
        const passed = !check || check.ok;
        const proof = passed && change.kind === "fix" ? await this.prove(id, commit) : undefined;
        if (!passed) {
          problem = `\`${check.command}\` fails`;
          feedback = `The check fails.\n\n${section("output", `$ ${check.command}\n${check.output}`)}`;
        } else if (proof && !proof.ok) {
          problem = proof.text;
          feedback = proof.text;
        } else {
          if (needsReview) {
            findings = await this.review(change, commit, previous);
          }
          const blocking = findings.filter((finding) => finding.severity === "blocking");
          if (blocking.length === 0) return { commit, findings };
          problem = `The review found ${blocking.length} blocking problem(s)`;
          feedback = `A reviewer found problems. If one is wrong, leave the code as it is and explain why in your final answer.\n\n${section("findings", JSON.stringify(blocking, null, 2))}`;
        }
        if (round === MAX_FIXES) {
          throw new Rejected(`${problem} after ${MAX_FIXES} attempts to fix it`, findings);
        }

        if (change.kind === "adapt") await showCommit(workspace, commit);
        const reply = await this.work(change, fixPrompt(change, feedback));
        const next = await snapshot(workspace, base, message);
        const stuck = !passed || proof?.ok === false;
        if (stuck && (await sameFiles(workspace, commit, next))) {
          throw new Rejected(`${problem}, and the agent changed nothing: ${reply}`, findings);
        }
        previous = findings.length > 0 ? { findings, reply } : undefined;
        commit = next;
        needsReview = true;
      }
    });
  }

  private async check(
    id: string,
    checkout: string,
    commit: string,
  ): Promise<CheckResult | undefined> {
    if (!this.config) return undefined;
    await showCommit(checkout, commit);
    const result = await runCheck(this.config, checkout, this.options.signal);
    this.emit(id, { type: "check", ...result });
    return result;
  }

  private async prove(id: string, commit: string) {
    if (!this.options.prove) return undefined;
    const startedAt = Date.now();
    const proof = await this.options.prove(id, commit);
    this.emit(id, { type: "proof", ...proof, durationMs: Date.now() - startedAt });
    return proof;
  }

  private async review(
    change: Change,
    commit: string,
    previous: { findings: Finding[]; reply: string } | undefined,
  ): Promise<Finding[]> {
    const { repo, limits, spending, signal, backupReviewer } = this.options;
    const { id, base, task } = change;
    let reviewer = this.reviewerFor(change.author);
    const patch = await git(repo, ["diff", "--no-ext-diff", "--no-color", base, commit]);
    // Its own checkout: what tests leave behind should not confuse the reviewer.
    return this.withCheckout(`${id}.review`, async (checkout) => {
      await showCommit(checkout, commit);
      const ask = (by: Reviewer) =>
        review(
          { reviewer: by, checkout, commit, task, patch, limits, spending, previous },
          {
            ...this.agentOptions(`${id}.review`),
            onPrompt: (prompt) => this.starting(id, "review", nameOf(by), prompt),
          },
        );
      const { findings, outcome } = await ask(reviewer).catch((error: unknown) => {
        const failed = signal?.aborted || error instanceof BudgetSpent || !backupReviewer;
        if (failed || nameOf(backupReviewer) === nameOf(reviewer)) throw error;
        const [from, to] = [nameOf(reviewer), nameOf(backupReviewer)];
        this.emit(id, { type: "switched", from, to, reason: explain(error) });
        reviewer = backupReviewer;
        return ask(reviewer);
      });
      this.count(id, "review", nameOf(reviewer), outcome);
      this.emit(id, { type: "review", reviewer: nameOf(reviewer), findings });
      return findings;
    });
  }

  /** Lets the change's author work on it again, and returns its final answer. */
  private async work(change: Change, prompt: string): Promise<string> {
    const { id, author, workspace, kind } = change;
    const { limits, spending, agents } = this.options;
    this.starting(id, kind, nameOf(author), prompt);
    const { outcome, by } = await runWithHandoff(
      author,
      { prompt, cwd: workspace, limits },
      this.agentOptions(`${id}.${kind}`),
      { spending, hold: spending?.budget.half(), others: agents },
    );
    // From here on someone else has to review it.
    change.author = by;
    this.count(id, kind, nameOf(by), outcome);
    if (outcome.status !== "completed") {
      throw new Rejected(`${by.adapter.label} could not fix it: ${outcome.text}`);
    }
    return outcome.text;
  }

  private starting(thread: string, kind: ExtraWork["kind"], agent: string, prompt: string) {
    this.emit(thread, { type: "work_started", kind, agent, prompt });
  }

  private count(
    thread: string,
    kind: ExtraWork["kind"],
    agent: string,
    { status, usage, costUsd }: AgentOutcome,
  ): void {
    const work = { kind, agent, status, usage, costUsd };
    this.extraWork.push({ thread, ...work });
    this.emit(thread, { type: "work_finished", ...work });
  }

  /** Nobody reviews their own work. */
  private reviewerFor(author: Agent): Reviewer {
    const { reviewer } = this.options;
    const isAuthor = reviewer && "adapter" in reviewer && reviewer.adapter.id === author.adapter.id;
    return reviewer && !isAuthor ? reviewer : this.otherThan(author.adapter.id);
  }

  private otherThan(adapterId: string): Agent {
    const other = this.options.agents.find(({ adapter }) => adapter.id !== adapterId);
    if (!other) throw new Rejected("There is no second agent to review it");
    return other;
  }

  private async filesWithMarkers(commit: string, files: string[]): Promise<string[]> {
    const search = ["grep", "--name-only", "-z", "-E", "^(<{7}|>{7}) ", commit, "--", ...files];
    const found = await git(this.options.repo, search).catch((error: { code?: unknown }) => {
      if (error.code === 1) return ""; // no matches
      throw error;
    });
    return found
      .split("\0")
      .filter(Boolean)
      .map((name) => name.slice(commit.length + 1));
  }

  private withCheckout<T>(name: string, action: (dir: string) => Promise<T>): Promise<T> {
    return withCheckout(this.options, name, action);
  }

  private agentOptions(label: string): RunAgentOptions {
    const { signal, onEvent, session } = this.options;
    return {
      ...(signal ? { signal } : {}),
      onEvent(event, raw) {
        session.log.append(label, event.type, event, raw);
        onEvent?.(label, event);
      },
    };
  }

  private emit(thread: string, event: PipelineEvent | SwitchedEvent): void {
    const log: EventLog = this.options.session.log;
    log.append(thread, event.type, event);
    this.options.onEvent?.(thread, event);
  }
}

/** A checkout of its own for as long as the action takes. */
export async function withCheckout<T>(
  { repo, session, baseCommit }: Pick<PipelineOptions, "repo" | "session" | "baseCommit">,
  name: string,
  action: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = path.join(repo, STATE_DIR, "wt", session.runId, name);
  await addCheckout(repo, dir, baseCommit);
  try {
    return await action(dir);
  } finally {
    // A leftover directory is a nuisance, not a reason to throw away the result.
    await removeCheckout(repo, dir).catch(() => {});
  }
}

type SwitchedEvent = Extract<AgentEvent, { type: "switched" }>;

/** An easy task that did not pass goes to the better model, unless someone else took over. */
function authorOf({ adapter, fixer }: ThreadSpec, { by }: ThreadReport): Agent {
  return fixer && by.adapter.id === adapter.id ? fixer : by;
}

function rejection(error: unknown): Pick<Verdict, "status" | "reason" | "findings"> {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    status: "rejected",
    reason,
    findings: error instanceof Rejected ? error.findings : [],
  };
}

function fixPrompt({ task, kind }: Change, feedback: string): string {
  const situation =
    kind === "fix"
      ? "You worked on the task below, and your changes are in this checkout. They cannot be merged yet."
      : "Another agent did the task below. This checkout has its change, merged with work that came before it. The two do not work together yet. Keep what both sides set out to do.";
  return [situation, feedback, "Fix this and nothing else.", section("task", task)].join("\n\n");
}

function conflictPrompt(task: string, files: string[]): string {
  return [
    `Another agent did the task below, and its change conflicts with work that was merged first. This checkout has both, with conflict markers in: ${files.join(", ")}. The first side of each conflict is the merged work, the second is the change.`,
    "Resolve the conflicts so that both sides keep doing what they set out to do, and remove every marker. A file may also be in conflict because one side deleted it. Change nothing else.",
    section("task", task),
  ].join("\n\n");
}
