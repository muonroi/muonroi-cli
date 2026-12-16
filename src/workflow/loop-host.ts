import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { TaskRequest, ToolResult } from "../types/index.js";
import { ensurePlanningWorkspace } from "./config-bridge.js";
import { fireFlowVerifyOutcome, logFlowNativeEvent } from "./ee-closure.js";
import {
  dispatchConfigEnsure,
  dispatchLoopRenderHooks,
  dispatchStateUpdate,
  type LoopHooksEnvelope,
  PHASE_TO_FLOW_STATUS,
} from "./flow-dispatch.js";
import { allLoopHostPoints, loadLoopHostContract } from "./flow-runtime.js";
import { buildFlowPerspectiveTaskRequest } from "./model-tier.js";
import { planningArtifact } from "./paths.js";
import {
  extractPlanTitle,
  mirrorVerifyMdToPhaseDir,
  syncTaskPhaseOnPlan,
  syncTaskPhaseOnVerifyPass,
} from "./phase-sync.js";
import { type PlanCouncilOpts, type PlanCouncilResult, type RunPerspectiveFn, runPlanCouncil } from "./plan-council.js";
import { runTaskShip } from "./ship-bridge.js";
import type { FlowPhase } from "./types.js";
import { readState, readWorkflowKind, setStateField } from "./workflow-engine.js";

export interface LoopHostContext {
  mainReviewAssessment?: PlanCouncilOpts["mainAssessment"];
  beforeReviewPersist?: () => void | Promise<void>;
  cwd: string;
  sessionModelId: string;
  depth: string;
  phase?: FlowPhase | null;
  sessionId?: string;
  runPerspectiveFn?: RunPerspectiveFn;
  revisionCycle?: number;
  verifyPassed?: boolean;
  verifyEvidence?: Record<string, unknown>;
  planBody?: string;
  planTitle?: string;
  shipNotes?: string[];
  commitMessage?: string;
  runDebate?: PlanCouncilOpts["runDebate"];
  abortSignal?: AbortSignal;
  /** Output of plan:post — this call's plan-council result (F3 N4: callers read it instead of re-parsing disk). */
  planCouncilResult?: PlanCouncilResult;
}

export interface LoopPointResult {
  point: string;
  flowHooks?: LoopHooksEnvelope;
  overlayRan: boolean;
  overlayError?: string;
}

type OverlayHandler = (ctx: LoopHostContext) => Promise<void> | void;

/**
 * Full Loop Host — fires flow-core loop render-hooks then muonroi overlay handlers.
 * flow-core owns capability registry + hook resolution; muonroi owns plan-council + execute gates.
 */
export class FlowLoopHost {
  private overlays = new Map<string, OverlayHandler>();
  private readonly hostProfile = {
    embeddingMode: "imperative" as const,
    commandSurface: "slash-programmatic" as const,
    hookBus: "host" as const,
    stateIO: "filesystem" as const,
    runtime: "bun" as const,
    native_host: "muonroi-cli",
  };

  constructor() {
    this.registerDefaultOverlays();
  }

  registerOverlay(point: string, handler: OverlayHandler): void {
    this.overlays.set(point, handler);
  }

  contractSteps() {
    return loadLoopHostContract();
  }

  canonicalPoints(): string[] {
    return allLoopHostPoints();
  }

  /** Bootstrap .planning/ via flow-tools + muonroi config bridge. */
  ensureHost(cwd: string, sessionModelId: string): void {
    dispatchConfigEnsure(cwd);
    ensurePlanningWorkspace(cwd, sessionModelId);
  }

  getHostProfile() {
    return { ...this.hostProfile };
  }

  /**
   * Fire one loop point: flow-core hooks first (observability + gate metadata),
   * then muonroi overlay (plan-council, phase advance).
   */
  async firePoint(point: string, ctx: LoopHostContext): Promise<LoopPointResult> {
    ctx.abortSignal?.throwIfAborted();
    this.ensureHost(ctx.cwd, ctx.sessionModelId);

    const canonical = this.canonicalPoints();
    let flowHooks: LoopHooksEnvelope | undefined;
    if (canonical.includes(point)) {
      const flowResult = dispatchLoopRenderHooks(ctx.cwd, point);
      flowHooks = flowResult.ok ? flowResult.data : undefined;
    }

    if (flowHooks?.activeHooks?.some((h) => h.blocking === true && h.kind === "gate")) {
      console.error(
        `[flow-loop-host] blocking gate at ${point}: ${JSON.stringify(flowHooks.activeHooks.filter((h) => h.blocking))}`,
      );
    }

    let overlayRan = false;
    let overlayError: string | undefined;
    const overlay = this.overlays.get(point);
    if (overlay) {
      overlayRan = true;
      try {
        await overlay(ctx);
      } catch (err) {
        overlayError = (err as Error).message;
        console.error(`[flow-loop-host] overlay ${point} failed: ${overlayError}`);
        ctx.abortSignal?.throwIfAborted();
      }
    }

    return { point, flowHooks, overlayRan, overlayError };
  }

  /** Map tool lifecycle → loop points. */
  async onDiscussComplete(ctx: LoopHostContext): Promise<LoopPointResult> {
    return this.firePoint("discuss:post", ctx);
  }

  async onPlanWritten(ctx: LoopHostContext): Promise<LoopPointResult> {
    return this.firePoint("plan:pre", ctx);
  }

  /** plan:post (council) + plan-review:post (execute gate). */
  async onPlanReviewComplete(ctx: LoopHostContext): Promise<LoopPointResult> {
    await this.firePoint("plan:post", ctx);
    return this.firePoint("plan-review:post", ctx);
  }

  async onExecuteStart(ctx: LoopHostContext): Promise<LoopPointResult> {
    return this.firePoint("execute:pre", ctx);
  }

  async onExecuteComplete(ctx: LoopHostContext): Promise<LoopPointResult> {
    return this.firePoint("execute:post", ctx);
  }

  async onVerifyComplete(ctx: LoopHostContext): Promise<LoopPointResult> {
    await this.firePoint("verify:pre", ctx);
    return this.firePoint("verify:post", ctx);
  }

  async onShipComplete(ctx: LoopHostContext): Promise<LoopPointResult> {
    await this.firePoint("ship:pre", ctx);
    return this.firePoint("ship:post", ctx);
  }

  private registerDefaultOverlays(): void {
    this.registerOverlay("discuss:post", (ctx) => {
      this.advanceTaskPhase(ctx, "plan");
    });

    this.registerOverlay("plan:pre", (ctx) => {
      if (readWorkflowKind(ctx.cwd) === "product") return;
      const planPath = planningArtifact(ctx.cwd, "PLAN.md");
      try {
        if (!existsSync(planPath)) return;
        const body = ctx.planBody ?? readFileSync(planPath, "utf8");
        const title = ctx.planTitle ?? extractPlanTitle(body);
        syncTaskPhaseOnPlan(ctx.cwd, {
          planTitle: title,
          planBody: body,
          sessionId: ctx.sessionId,
        });
      } catch (err) {
        console.error(`[flow-loop-host] plan:pre phase-sync failed: ${(err as Error).message}`);
      }
    });

    this.registerOverlay("plan:post", async (ctx) => {
      const started = Date.now();
      const reviewId = randomUUID();
      let council: Awaited<ReturnType<typeof runPlanCouncil>>;
      try {
        council = await runPlanCouncil({
          cwd: ctx.cwd,
          sessionModelId: ctx.sessionModelId,
          depth: ctx.depth,
          runPerspectiveFn: ctx.runPerspectiveFn,
          revisionCycle: ctx.revisionCycle,
          runDebate: ctx.runDebate,
          abortSignal: ctx.abortSignal,
          reviewId,
          beforePersist: ctx.beforeReviewPersist,
          mainAssessment: ctx.mainReviewAssessment,
        });
      } catch (error) {
        logFlowNativeEvent(ctx.sessionId ?? "flow-native", {
          phase: ctx.phase ?? readState(ctx.cwd).phase,
          depth: ctx.depth,
          loopPoint: "plan:post",
          reviewId,
          reviewOutcome: "error",
          requestedModelId: ctx.sessionModelId,
          durationMs: Date.now() - started,
          reviewError: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      ctx.planCouncilResult = council;
      logFlowNativeEvent(ctx.sessionId ?? "flow-native", {
        phase: ctx.phase ?? readState(ctx.cwd).phase,
        depth: ctx.depth,
        loopPoint: "plan:post",
        planVerified: council.verdict === "pass",
        councilPerspectives: council.perspectives.length,
        leaderModelId: council.leaderModelId,
        councilContextChars: council.contextBundleChars,
        councilHadPriorConcerns: council.hadPriorConcerns,
        councilVerdictSource: council.verdictSource,
        councilVerdictParseFailed: council.verdictParseFailed,
        councilVerdict: council.verdict,
        councilConcernCount: council.concerns?.length ?? 0,
        reviewId,
        reviewOutcome: "complete",
        durationMs: Date.now() - started,
        planReviewPath: council.planReviewPath,
        planVerifyPath: council.planVerifyPath,
      });
    });

    this.registerOverlay("plan-review:post", (ctx) => {
      const state = readState(ctx.cwd);
      if (state.planVerified) {
        this.advanceTaskPhase(ctx, "execute");
      }
    });

    this.registerOverlay("execute:pre", (ctx) => {
      dispatchStateUpdate(ctx.cwd, "Status", "In progress");
    });

    this.registerOverlay("execute:post", (ctx) => {
      this.advanceTaskPhase(ctx, "verify");
    });

    this.registerOverlay("verify:pre", (_ctx) => {
      /* Tests/self-verify run in flow_verify tool body. */
    });

    this.registerOverlay("verify:post", (ctx) => {
      const passed = ctx.verifyPassed === true;
      fireFlowVerifyOutcome({
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        depth: ctx.depth,
        passed,
        evidence: ctx.verifyEvidence,
      });
      if (!passed) {
        this.advanceTaskPhase(ctx, "debug");
        dispatchStateUpdate(ctx.cwd, "Status", "In progress");
        return;
      }
      if (readWorkflowKind(ctx.cwd) !== "product") {
        const evidence = typeof ctx.verifyEvidence?.evidence === "string" ? ctx.verifyEvidence.evidence : undefined;
        const sync = syncTaskPhaseOnVerifyPass(ctx.cwd, {
          evidence,
          sessionId: ctx.sessionId,
        });
        const phaseDir = sync.phaseDirName;
        if (phaseDir) mirrorVerifyMdToPhaseDir(ctx.cwd, phaseDir);
      }
      this.advanceTaskPhase(ctx, "review");
      dispatchStateUpdate(ctx.cwd, "Status", PHASE_TO_FLOW_STATUS.review ?? "Phase complete");
    });

    this.registerOverlay("ship:pre", (ctx) => {
      dispatchStateUpdate(ctx.cwd, "Status", "Phase complete");
    });

    this.registerOverlay("ship:post", (ctx) => {
      const result = runTaskShip({
        cwd: ctx.cwd,
        notes: ctx.shipNotes,
        commitMessage: ctx.commitMessage,
      });
      logFlowNativeEvent(ctx.sessionId ?? "flow-native", {
        phase: "review",
        depth: ctx.depth,
        loopPoint: "ship:post",
        shipNotes: result.notes,
      });
    });
  }

  private advanceTaskPhase(ctx: LoopHostContext, phase: FlowPhase): void {
    setStateField(ctx.cwd, "Phase", phase);
    setStateField(ctx.cwd, "Depth", ctx.depth);
    const status = PHASE_TO_FLOW_STATUS[phase];
    if (status) {
      dispatchStateUpdate(ctx.cwd, "Status", status);
    }
  }
}

let _defaultHost: FlowLoopHost | null = null;

export function getFlowLoopHost(): FlowLoopHost {
  if (!_defaultHost) _defaultHost = new FlowLoopHost();
  return _defaultHost;
}

export function taskToRunPerspectiveFn(
  runTask: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>,
  sessionModelId: string,
): RunPerspectiveFn {
  return async (prompt, perspective) => {
    const result = await runTask(buildFlowPerspectiveTaskRequest(prompt, perspective, sessionModelId));
    return result.output ?? "";
  };
}

export function loopHostContext(
  cwd: string,
  sessionModelId: string,
  depth: string,
  opts?: Pick<
    LoopHostContext,
    | "runPerspectiveFn"
    | "revisionCycle"
    | "phase"
    | "sessionId"
    | "verifyPassed"
    | "verifyEvidence"
    | "planBody"
    | "planTitle"
    | "shipNotes"
    | "commitMessage"
    | "runDebate"
    | "abortSignal"
    | "beforeReviewPersist"
    | "mainReviewAssessment"
  >,
): LoopHostContext {
  return {
    cwd,
    sessionModelId,
    depth,
    phase: opts?.phase ?? readState(cwd).phase,
    sessionId: opts?.sessionId,
    runPerspectiveFn: opts?.runPerspectiveFn,
    revisionCycle: opts?.revisionCycle,
    verifyPassed: opts?.verifyPassed,
    verifyEvidence: opts?.verifyEvidence,
    planBody: opts?.planBody,
    planTitle: opts?.planTitle,
    shipNotes: opts?.shipNotes,
    commitMessage: opts?.commitMessage,
    runDebate: opts?.runDebate,
    abortSignal: opts?.abortSignal,
    beforeReviewPersist: opts?.beforeReviewPersist,
    mainReviewAssessment: opts?.mainReviewAssessment,
  };
}
