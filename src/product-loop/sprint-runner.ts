/**
 * src/product-loop/sprint-runner.ts
 *
 * Inner sprint loop body: plan -> implement -> verify -> judge -> done-gate.
 *
 * Wires together (no behavioural changes to any of them):
 *   - council.runCouncil       (planner, skipClarification = true)
 *   - processMessageFn         (implementer, host orchestrator's tool loop)
 *   - verify.runVerifyOrchestration (engineering floor)
 *   - product-loop.done-gate   (5-condition Definition-of-Done)
 *   - product-loop.circuit-breakers (CB-1 cost / CB-2 oscillation / CB-3 verify-blank)
 *   - product-loop.feedback-routing (failed cond -> next sprint focus)
 *   - product-loop.cost-scoper (per-product reservation + commit)
 *   - product-loop.phase-tracker-bridge (EE phase-outcome on sprint boundary)
 *   - product-loop.role-memory (per-role 2KB rolling memory)
 *
 * Critical ordering:
 *   - CB-3 (verify-blank) is checked BEFORE the planner runs on sprint 1, since
 *     a missing recipe should fail-closed without spending council tokens.
 *   - CB-1 (cost) uses history BEFORE this sprint commits its cost — CB-1 is a
 *     projection check, not a retroactive one.
 *   - CB-2 (oscillation) is checked AFTER this sprint's score is known.
 */

import * as path from "node:path";
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { runAdherenceStage } from "./sprint-step-adherence.js";
import { runSprintGates } from "./sprint-step-gates.js";
import { runCompletenessRecheck, runImplementStage } from "./sprint-step-implement.js";
import { runItemDebateStage } from "./sprint-step-item-debate.js";
import { runJudgeStage } from "./sprint-step-judge.js";
import { runRecordStage } from "./sprint-step-record.js";
import { runVerifyStage } from "./sprint-step-verify.js";

// Re-exported so existing callers that import extractPlanTargetPaths from this
// file (its pre-S3a home) keep working unchanged — the implementation moved to
// plan-target-paths.ts (a leaf module) to share it with sprint-plan-artifact.ts
// without a circular import; behaviour is byte-identical.
export { extractPlanTargetPaths } from "./plan-target-paths.js";

import { readRunSpendUsd } from "./run-spend.js";
import type { SprintEnv } from "./sprint-state.js";
import { createSprintState, type RunSprintArgs } from "./sprint-state.js";
import { runPlanStage } from "./sprint-step-plan.js";
import { runVerifyRecipePreflight } from "./sprint-step-preflight.js";
import type { DriverContext, IterationState } from "./types.js";

export {
  buildIsolatedImplTimeoutMessage,
  getImplIdleTimeoutMs,
  getImplTotalTimeoutMs,
  getIsolatedImplCeilingMs,
  getIsolatedImplIdleTimeoutMs,
  getSprintIsolatedImplEnabled,
  IMPL_EXECUTION_DIRECTIVE,
  type IsolatedImplObservation,
  type IsolatedImplTimeoutCause,
  IsolatedImplTimeoutError,
  logSprintImplError,
  resolveImplFailureReason,
  runIsolatedImplWithDeadline,
  shouldUseIsolatedImpl,
  withImplIdleWatchdog,
  withIsolatedImplDeadline,
} from "./sprint-impl-stage.js";
export {
  applyTaskVerdictsToPlanArtifact,
  buildAdherenceRecord,
  buildDisabledAdherenceRecord,
  buildErrorAdherenceRecord,
  buildJudgeDiffSummary,
  computeMissingPlanTargets,
  detectExistingPlanTargets,
  extractDeferredTargetPaths,
  getImplRecheckEnabled,
  persistSprintPlan,
  readPersistedSprintPlan,
  sprintPlanPath,
} from "./sprint-plan-support.js";
export { createProductLlm, detectRoleFromSystem } from "./sprint-product-llm.js";
export type { RunSprintArgs } from "./sprint-state.js";
export { _resetCb2RetryUsed } from "./sprint-step-judge.js";
export {
  buildVerifyTimeoutMessage,
  computeVerifyBudget,
  getVerifyBudgetCeilingMs,
  getVerifyBudgetFloorMs,
  getVerifyBudgetMultiplier,
  resolveVerifyBudget,
  type VerifyBudget,
  type VerifyBudgetBasis,
  type VerifyStageObservation,
} from "./sprint-verify-budget.js";
export { buildVerifyAgent, runVerifyWithWatchdog } from "./sprint-verify-stage.js";

export {
  computeFailureSignature,
  loadVerifyFailureSignatures,
  pushFailureToEE,
  recordVerifyFailureAndMaybePush,
  saveVerifyFailureSignatures,
  type VerifyFailureRecord,
  type VerifyFailureSignatures,
} from "./verify-failure-tracking.js";

/**
 * Run a single sprint. Yields StreamChunk events for the UI and returns the
 * resulting IterationState (already persisted to iterations.md before return).
 *
 * Throws on circuit-breaker halt — caller (loop driver) catches and writes
 * the appropriate halt state to manifest/state.
 */

export async function* runSprint(args: RunSprintArgs): AsyncGenerator<StreamChunk, IterationState, unknown> {
  const { sprintN, ctx, productSpec, roleAssignments, history, carryOver, phaseScope } = args;
  const runDir = path.join(ctx.flowDir, "runs", ctx.runId);
  const cwd = ctx.cwd ?? runDir;

  // ── Step 1: no cost projection ────────────────────────────────────────────
  // CB-1 (halt when projected spend exceeds the cap's headroom) was deleted, not
  // merely disabled: `/ideal` has no spend cap (user decision), so there is
  // nothing to re-wire it to. Spend is still MEASURED for this sprint below.

  // N4(a) — snapshot the authoritative spend gauge at sprint entry so the
  // sprint's `Cost:` line in iterations.md is a MEASURED delta. It was
  // hardcoded `costUsd: 0` ("observed via the per-product ledger"), which is why
  // run mttwpmu8ee5b reported `Cost: 0.000` for both sprints of a $0.78 run.
  const sprintSpendStart = readRunSpendUsd(ctx.sessionId);
  if (!sprintSpendStart.known) {
    logger.warn("orchestrator", `[budget] sprint ${sprintN} started with an unreadable spend gauge`, {
      runId: ctx.runId,
      sprintN,
      reason: sprintSpendStart.reason,
    });
  }

  const noopProcess: NonNullable<DriverContext["processMessageFn"]> = async function* () {
    /* no host orchestrator wired during planning */
  };
  const env: SprintEnv = {
    sprintN,
    ctx,
    productSpec,
    roleAssignments,
    history,
    carryOver,
    phaseScope,
    runDir,
    cwd,
    sprintSpendStart,
    noopProcess,
  };
  const state = createSprintState();

  const preflight = yield* runVerifyRecipePreflight(env);
  if (preflight.halted) return undefined as unknown as IterationState;
  const { verifyAgent, verifyRecipe } = preflight;

  const { planSynthesis, planQualityNote, councilTopic, productLlm } = yield* runPlanStage(env, state);

  yield* runImplementStage(env, state, planSynthesis, planQualityNote);

  yield* runCompletenessRecheck(env, planSynthesis);

  yield* runAdherenceStage(env, state, planSynthesis);

  yield* runVerifyStage(env, state, verifyAgent, verifyRecipe, planSynthesis);

  yield* runSprintGates(env, state, productLlm);

  const { verdict, currentCriteria } = yield* runJudgeStage(env, state, productLlm);

  const iter = yield* runRecordStage(env, state, verdict, currentCriteria);

  yield* runItemDebateStage(env, state, iter, currentCriteria, councilTopic, productLlm);

  return iter;
}
