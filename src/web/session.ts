import { readFile } from "node:fs/promises";
import path from "node:path";
import { audit } from "../audit/audit.js";
import {
  type CoordinateOptions,
  coordinate,
  type PlanDecision,
} from "../coordinator/coordinate.js";
import { EVALS_FILE, loadEvals } from "../eval/config.js";
import { evaluate } from "../eval/eval.js";
import { git } from "../git.js";
import type { MergeReport } from "../pipeline/pipeline.js";
import { type RunSession, startRun } from "../run.js";
import type { Team } from "../team/team.js";
import { isInCheckout, mergeIntoCheckout, STATE_DIR } from "../worktree.js";
import type { Hub } from "./hub.js";

/** A request that cannot be carried out as things stand. The message is for the user. */
export class RequestError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface SessionOptions extends Pick<CoordinateOptions, "limits" | "merge" | "baseRef"> {
  team: Team;
}

interface ActiveRun {
  runId: string;
  controller: AbortController;
  done: Promise<void>;
  /** The plan that waits for an answer. */
  pending?: { number: number; resolve: (decision: PlanDecision) => void };
}

/** Everything the browser can ask for. Runs one goal at a time. */
export class ChatSession {
  private active: ActiveRun | undefined;

  constructor(
    private readonly repo: string,
    private readonly hub: Hub,
    private readonly options: SessionOptions,
  ) {}

  startGoal(goal: string): { runId: string } {
    const { team, ...options } = this.options;
    const earlier = this.hub.conversation();
    return this.start(
      () => team.members(),
      (members, shared) => coordinate({ ...options, ...members, ...shared, goal, earlier }),
    );
  }

  /** Measures first, and asks about the tasks like about any other plan. */
  startAudit(paths: string[]): { runId: string } {
    const { team, limits, baseRef } = this.options;
    return this.start(
      () => team.workers(),
      (workers, shared) => audit({ limits, baseRef, ...workers, ...shared, paths }),
    );
  }

  /** What it may cost is on the button, so a click on that is the approval. */
  async startEval(): Promise<{ runId: string }> {
    const { team, limits } = this.options;
    const evals = await this.evals();
    if (!evals) throw new RequestError(409, `There is no ${EVALS_FILE} in this project`);
    return this.start(
      () => team,
      (team, { cwd, session, signal }) =>
        evaluate({ ...{ cwd, session, signal, team, limits, evals }, approve: async () => true }),
    );
  }

  async evals() {
    try {
      return await loadEvals(this.repo);
    } catch (error) {
      throw new RequestError(409, error instanceof Error ? error.message : String(error));
    }
  }

  private start<T>(
    findTeam: () => T,
    work: (
      team: T,
      shared: Pick<CoordinateOptions, "cwd" | "approve"> & {
        session: RunSession;
        signal: AbortSignal;
      },
    ) => Promise<unknown>,
  ): { runId: string } {
    if (this.active) throw new RequestError(409, "A goal is already being worked on");
    let team: T;
    try {
      team = findTeam();
    } catch (error) {
      throw new RequestError(409, error instanceof Error ? error.message : String(error));
    }
    const session = startRun(this.repo, this.hub.push);
    const { runId } = session;
    const controller = new AbortController();
    const active: ActiveRun = { runId, controller, done: Promise.resolve() };
    this.active = active;
    active.done = work(team, {
      cwd: this.repo,
      session,
      signal: controller.signal,
      approve: (_, number) =>
        new Promise((resolve) => {
          active.pending = { number, resolve };
        }),
    })
      .then(
        () => {},
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          session.log.append("coordinator", "finished", { status: "failed", error: message });
        },
      )
      .finally(() => {
        this.active = undefined;
      });
    return { runId };
  }

  /** `number` says which plan the user saw, so an old tab cannot approve a newer plan. */
  decidePlan(runId: string, number: number, decision: PlanDecision): void {
    const pending = this.active?.runId === runId ? this.active.pending : undefined;
    if (pending?.number !== number) {
      throw new RequestError(409, "This plan is no longer waiting for an answer");
    }
    delete this.active?.pending;
    pending.resolve(decision);
  }

  cancel(runId: string): void {
    if (this.active?.runId !== runId) throw new RequestError(409, "This goal is not running");
    this.active.controller.abort();
    this.active.pending?.resolve({ type: "cancel" });
  }

  /** `commit` says which result the user saw. */
  async accept(runId: string, commit: string): Promise<void> {
    const result = this.mergeResult(runId);
    if (!result || result.commit !== commit) {
      throw new RequestError(409, "This is not the result of that run");
    }
    if (this.hub.find(runId, "accepted")) throw new RequestError(409, "It is already merged");
    const base = this.baseCommit(runId);
    if (!base || !(await isInCheckout(this.repo, base))) {
      throw new RequestError(
        409,
        `Your current branch does not contain the commit this work started from. Switch branches, or run: git merge ${result.branch}`,
      );
    }
    try {
      await mergeIntoCheckout(this.repo, commit, `Merge Dichestra run ${runId}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new RequestError(409, `Git could not merge, and your branch is unchanged: ${reason}`);
    }
    const branch = (await git(this.repo, ["branch", "--show-current"])).trim();
    // A second click can arrive while the first is still merging. Git then does nothing.
    if (this.hub.find(runId, "accepted")) return;
    this.hub.append(runId, "accepted", { commit, branch });
  }

  /** A thread's own patch, or everything that was merged. */
  async diff(runId: string, thread: string): Promise<string> {
    if (thread === "integration") {
      const result = this.mergeResult(runId);
      const base = this.baseCommit(runId);
      if (!result || !base) throw new RequestError(404, "Nothing was merged in this run");
      const args = ["diff", "--no-ext-diff", "--no-color", base, result.commit];
      return git(this.repo, args).catch(() => {
        throw new RequestError(404, "The branch of this run is gone");
      });
    }
    // Only names that a log mentions become part of a path.
    const report = this.hub.find(runId, "thread_finished");
    if (!report || !/^[a-z][a-z0-9-]*$/.test(thread)) throw new RequestError(404, "No such diff");
    const file = path.join(this.repo, STATE_DIR, "runs", runId, `${thread}.patch`);
    return readFile(file, "utf8").catch(() => {
      throw new RequestError(404, "No such diff");
    });
  }

  async close(): Promise<void> {
    if (!this.active) return;
    const { runId, done } = this.active;
    this.cancel(runId);
    await done;
  }

  private mergeResult(runId: string): MergeReport["result"] {
    return (this.hub.find(runId, "merge_finished")?.data as MergeReport | undefined)?.result;
  }

  private baseCommit(runId: string): string | undefined {
    const data = this.hub.find(runId, "run_started")?.data;
    return (data as { baseCommit: string } | undefined)?.baseCommit;
  }
}
