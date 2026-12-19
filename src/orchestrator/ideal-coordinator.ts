/**
 * `/ideal` coordination state and host actions of an orchestrator Agent (moved from
 * orchestrator.ts, Agent split phase 2): the run record, the host autopilot, the
 * deliverable report and `/ideal status` / `/ideal abort`.
 *
 * The Agent creates one lazily and keeps every public method as a one-line
 * delegator. The host is late-bound closures over the Agent, so a test-time swap
 * of `agent.delegations` / `agent.session` or a spy on `agent.killDelegation` is
 * seen here.
 */

import type { ModelMessage } from "ai";
import { getLastIdealRun, persistIdealRun } from "../storage/index.js";
import type { SessionInfo, ToolResult } from "../types/index";
import { isBackgroundAutoWakeEnabled } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import { loadUserSettings } from "../utils/settings";
import type { DelegationManager } from "./delegations.js";
import { collectDeliverableReport, type DeliverableReport } from "./deliverable-gate.js";
import { type AutopilotDecision, resolveAutopilotConfig } from "./ideal-autopilot.js";
import { IdealAutopilotHost, type TurnEnd } from "./ideal-autopilot-host.js";
import { collectSignals, spentSince } from "./ideal-autopilot-signals.js";
import {
  formatIdealAbort,
  formatIdealStatus,
  type IdealCoordinationRun,
  type IdealJob,
  type IdealKillOutcome,
  jobsOfIdealRun,
} from "./ideal-coordination.js";
import type { ExecutionRole } from "./orchestration-policy.js";

export interface IdealCoordinatorHost {
  getCwd(): string;
  getSession(): SessionInfo | null;
  conversationView(): readonly ModelMessage[];
  getExecutionRole(): ExecutionRole;
  getDelegations(): DelegationManager;
  killDelegation(id: string): Promise<ToolResult>;
}

export class IdealCoordinator {
  constructor(private readonly host: IdealCoordinatorHost) {}

  /** Late-bound read of the owning Agent's session (narrowable, unlike a call). */
  private get session(): SessionInfo | null {
    return this.host.getSession();
  }

  /**
   * The `/ideal start` this orchestrator is coordinating, ONLY for an agent with
   * no session store (`persistSession: false`). With a session the run record
   * lives in the session's saved history (`persistIdealRun`), so it survives a
   * restart/resume and cannot leak into another session — see `readIdealRun`.
   */
  private unsavedIdealRun: IdealCoordinationRun | null = null;
  /** Workers stopped by /ideal abort: their cancellation notice is recorded, never a wake. */
  readonly abortedIdealJobIds = new Set<string>();
  private _idealAutopilot: IdealAutopilotHost | null = null;

  /**
   * The session's open `/ideal` run. Read from saved history on every call, not
   * cached: the record then follows the session across restart/resume, and a
   * `/new` session in the same process starts with none. Throws when the
   * session store cannot be read.
   */
  readIdealRun(): IdealCoordinationRun | null {
    return this.session ? getLastIdealRun(this.session.id) : this.unsavedIdealRun;
  }

  /** Record (or, with null, close) the run. Returns false when it could not be saved. */
  private writeIdealRun(run: IdealCoordinationRun | null): boolean {
    if (!this.session) {
      this.unsavedIdealRun = run;
      return true;
    }
    return persistIdealRun(this.session.id, run);
  }

  /** Delegations of `run`, oldest first. */
  private async idealRunJobs(run: IdealCoordinationRun): Promise<IdealJob[]> {
    try {
      return jobsOfIdealRun(run, await this.host.getDelegations().ledgerSnapshot());
    } catch (err) {
      logger.warn("orchestrator", "/ideal: delegation ledger unreadable", { error: String(err) });
      throw err;
    }
  }

  /**
   * Host autopilot of the open `/ideal` run: after a turn ends with the root goal
   * still open, the UI asks `idealAutopilotAfterTurn` what to do and starts the
   * next turn itself (ideal-autopilot.ts has the stop conditions).
   */
  get idealAutopilot(): IdealAutopilotHost {
    this._idealAutopilot ??= new IdealAutopilotHost({
      cwd: () => this.host.getCwd(),
      sessionId: () => this.session?.id,
      readRun: () => this.readIdealRun(),
      writeRun: (run) => this.writeIdealRun(run),
      jobs: (run) => this.idealRunJobs(run),
      rootCompletion: () => this.idealRootCompletion(),
      collectSignals,
      spentSince,
      config: () => resolveAutopilotConfig(process.env, loadUserSettings().idealAutopilot),
      autoWake: () => isBackgroundAutoWakeEnabled(),
      emit: (event) => {
        try {
          (
            globalThis as Record<string, unknown> as { __muonroiAgentRuntime?: { emitEvent: (e: unknown) => void } }
          ).__muonroiAgentRuntime?.emitEvent(event);
        } catch (err) {
          logger.warn("orchestrator", "/ideal autopilot: LiveEvent emit failed", {
            kind: String(event.kind),
            error: String(err),
          });
        }
      },
      now: () => new Date(),
      log: {
        info: (msg, ctx) => logger.info("orchestrator", msg, ctx),
        warn: (msg, ctx) => logger.warn("orchestrator", msg, ctx),
        error: (msg, ctx) => logger.error("orchestrator", msg, ctx),
      },
    });
    return this._idealAutopilot;
  }

  /**
   * Whether the pinned root goal is complete: `root_status=complete` on the
   * working ledger and, when this session owns a native FLOW plan, a recorded
   * `flow_verify` pass — the same two facts the ledger's own completion gate
   * required when the claim was accepted (working-context.ts).
   */
  private async idealRootCompletion(): Promise<{
    complete: boolean;
    verification: string | null;
    openItems: number;
    deliverableRefusals: string[];
  }> {
    const sessionId = this.session?.id;
    if (!sessionId) return { complete: false, verification: null, openItems: 0, deliverableRefusals: [] };
    const [{ WorkingContext }, { ownedCompletionScope }] = await Promise.all([
      import("./working-context.js"),
      import("./completion-scope.js"),
    ]);
    const cwd = this.host.getCwd();
    const ledger = new WorkingContext(sessionId, cwd, this.host.conversationView()).snapshot();
    const facts = ownedCompletionScope(cwd, sessionId, "orchestrator", false);
    const verification = facts?.implementationVerification ?? null;
    const rootClosed = ledger.root_goal.trim() !== "" && ledger.root_status === "complete";
    // A closed ledger is not enough: the deliverable itself (commits, tracked files) is measured from git.
    const deliverableRefusals = rootClosed ? ((await this.deliverableReport())?.refusals ?? []) : [];
    return {
      complete:
        rootClosed && (verification === null || verification === "recorded_pass") && !deliverableRefusals.length,
      verification,
      openItems: ledger.root_status === "open" ? ledger.open_items.filter((i) => i.trim()).length : 0,
      deliverableRefusals,
    };
  }

  /**
   * Host-measured facts about the run's deliverable (commits since the run's base, untracked/ignored
   * files the workers wrote, a source-vs-output fidelity probe for conversion goals) and the refusals
   * that follow. Null when nothing can be measured or the session has no goal text yet. Never throws:
   * a measurement failure is logged and the gate stays open rather than blocking on a broken probe.
   */
  async deliverableReport(): Promise<DeliverableReport | null> {
    try {
      const sessionId = this.session?.id;
      if (!sessionId) return null;
      const { WorkingContext } = await import("./working-context.js");
      const cwd = this.host.getCwd();
      let run: IdealCoordinationRun | null = null;
      try {
        run = this.readIdealRun();
      } catch (err) {
        logger.warn("orchestrator", "deliverable gate: /ideal run record unreadable", { error: String(err) });
      }
      const ledger = new WorkingContext(sessionId, cwd, this.host.conversationView()).snapshot();
      const goalTexts = [run?.goal, ledger.root_goal, ...ledger.constraints, ...ledger.open_items].filter(
        (t): t is string => typeof t === "string" && t.trim() !== "",
      );
      if (!goalTexts.length) return null;
      const sinceIso = run?.startedAt ?? this.session?.createdAt?.toISOString() ?? null;
      return collectDeliverableReport({
        cwd,
        goalTexts,
        baseCommit: run?.baseCommit ?? null,
        sinceIso,
        writtenPaths: await this.host.getDelegations().writtenPaths(sinceIso),
      });
    } catch (err) {
      logger.warn("orchestrator", "deliverable gate: measurement failed; not refusing on it", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * A turn of the run ended. Returns what the host does next (`continue` carries
   * the prompt and transcript label for the next turn). `none` for any session
   * without an armed autopilot, so the UI can call this after every turn.
   */
  async idealAutopilotAfterTurn(turn: TurnEnd): Promise<AutopilotDecision> {
    if (this.host.getExecutionRole() !== "orchestrator") return { action: "none" };
    return this.idealAutopilot.afterTurn(turn);
  }

  /** True while the host would start another `/ideal` turn by itself. */
  isIdealAutopilotRunning(): boolean {
    return this.host.getExecutionRole() === "orchestrator" && this.idealAutopilot.isRunning();
  }

  /** The user acted (Esc, a typed message): the autopilot yields. No-op when none is running. */
  yieldIdealAutopilot(reason: "user_message" | "user_interrupt"): void {
    if (this.host.getExecutionRole() === "orchestrator") this.idealAutopilot.yieldTo(reason);
  }

  /** `/ideal status` for the orchestrator role: host state only, no model call. */
  async renderIdealCoordinationStatus(): Promise<string> {
    const { readState } = await import("../workflow/workflow-engine.js");
    const cwd = this.host.getCwd();
    let flow = { phase: null as string | null, depth: null as string | null, planVerified: false, exists: false };
    try {
      const state = readState(cwd);
      flow = { phase: state.phase, depth: state.depth, planVerified: state.planVerified, exists: state.raw !== "" };
    } catch (err) {
      logger.warn("orchestrator", "/ideal status: FLOW state unreadable", { cwd, error: String(err) });
    }
    let run: IdealCoordinationRun | null;
    try {
      run = this.readIdealRun();
    } catch (err) {
      return `/ideal status: cannot read the run record: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    let jobs: IdealJob[] = [];
    if (run) {
      try {
        jobs = await this.idealRunJobs(run);
      } catch (err) {
        return `/ideal status: cannot read the worker ledger: ${err instanceof Error ? err.message : String(err)}\n`;
      }
    }
    const now = new Date();
    return formatIdealStatus({
      run,
      jobs,
      flow,
      now,
      autopilotLine: run ? this.idealAutopilot.statusLine(run, now) : null,
    });
  }

  /**
   * `/ideal abort` for the orchestrator role: kill every still-running worker
   * the run launched (the same kill path as the /jobs view) and close the run,
   * so a later status no longer reports it. No model call.
   */
  async abortIdealCoordination(): Promise<string> {
    let run: IdealCoordinationRun | null;
    try {
      run = this.readIdealRun();
    } catch (err) {
      return `/ideal abort: cannot read the run record, nothing was stopped: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    if (!run) return formatIdealAbort({ run: null, outcomes: [], finished: 0 });
    // First, so no continuation can start while the workers are being stopped.
    this.idealAutopilot.yieldTo("user_abort");
    let jobs: IdealJob[];
    try {
      jobs = await this.idealRunJobs(run);
    } catch (err) {
      return `/ideal abort: cannot read the worker ledger, nothing was stopped: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    const running = jobs.filter((job) => job.status === "running");
    const outcomes: IdealKillOutcome[] = [];
    for (const job of running) {
      // Registered BEFORE the kill: a notification poll already in flight can
      // claim the cancellation the moment the record is written.
      this.abortedIdealJobIds.add(job.id);
      const result = await this.host.killDelegation(job.id);
      if (!result.success) {
        this.abortedIdealJobIds.delete(job.id);
        logger.warn("orchestrator", "/ideal abort: worker did not stop", { id: job.id, output: result.output });
      }
      outcomes.push({ id: job.id, success: result.success, output: result.output ?? result.error ?? "" });
    }
    const closed = this.writeIdealRun(null);
    logger.info("orchestrator", "/ideal abort: run closed", {
      goal: run.goal,
      closed,
      stopped: outcomes.filter((o) => o.success).length,
      failed: outcomes.filter((o) => !o.success).length,
    });
    const text = formatIdealAbort({ run, outcomes, finished: jobs.length - running.length });
    return closed ? text : `${text}Warning: the run record could not be closed; /ideal status may still list it.\n`;
  }
}
