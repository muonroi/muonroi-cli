/**
 * src/product-loop/sprint-runner.ts
 *
 * Inner sprint loop body: plan -> implement -> verify -> judge -> done-gate.
 *
 * runSprint is the driver: it builds the sprint's read-only SprintEnv and its
 * multi-writer SprintState (sprint-state.ts), then runs one step module per stage:
 *   - Step 2   verify recipe + CB-3 halt   sprint-step-preflight.ts
 *   - Step 3   planning council + artifact  sprint-step-plan.ts
 *   - Step 4/4b implement + completeness    sprint-step-implement.ts
 *   - Step 4c  plan-adherence review        sprint-step-adherence.ts
 *   - Step 5   verify pass + verify-fix     sprint-step-verify.ts (+ sprint-verify-pass.ts)
 *   - 5b-5c    self-verify, goal gate       sprint-step-gates.ts
 *   - Step 6-7 judgment + CB-2              sprint-step-judge.ts
 *   - Step 8-9 persistence + carry-over     sprint-step-record.ts
 *   - C5       per-item debate              sprint-step-item-debate.ts
 * Step modules never import this file (tests replace it wholesale with vi.mock).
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
import { readRunSpendUsd } from "./run-spend.js";
import { createSprintState, type RunSprintArgs, type SprintEnv } from "./sprint-state.js";
import { runAdherenceStage } from "./sprint-step-adherence.js";
import { runSprintGates } from "./sprint-step-gates.js";
import { runCompletenessRecheck, runImplementStage } from "./sprint-step-implement.js";
import { runItemDebateStage } from "./sprint-step-item-debate.js";
import { runJudgeStage } from "./sprint-step-judge.js";
import { runPlanStage } from "./sprint-step-plan.js";
import { runVerifyRecipePreflight } from "./sprint-step-preflight.js";
import { runRecordStage } from "./sprint-step-record.js";
import { runVerifyStage } from "./sprint-step-verify.js";
import type { DriverContext, IterationState } from "./types.js";

// Re-exported so existing callers that import extractPlanTargetPaths from this
// file (its pre-S3a home) keep working unchanged — the implementation moved to
// plan-target-paths.ts (a leaf module) to share it with sprint-plan-artifact.ts
// without a circular import; behaviour is byte-identical.
export { extractPlanTargetPaths } from "./plan-target-paths.js";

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
