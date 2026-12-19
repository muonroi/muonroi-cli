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
import { type SprintItemDebateRecord, writeSprintItemDebate, writeSprintPlanArtifact } from "../flow/run-artifacts.js";
import type { CouncilStanceRow, StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { applyItemDebateToPlanArtifact } from "./item-debate-apply.js";
import { runItemDebate } from "./item-debate-runner.js";
import { runAdherenceStage } from "./sprint-step-adherence.js";
import { runSprintGates } from "./sprint-step-gates.js";
import { runCompletenessRecheck, runImplementStage } from "./sprint-step-implement.js";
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
import { readUndebatedGateRecord } from "./undebated-criteria-gate.js";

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

  // ── C5 — per-item debate: argue only the few plan items worth arguing ────
  // Runs AFTER S4 (verify-fix, above) and after this sprint's verdict/outcome/
  // criteria counts are already computed and durably written (Step 6-8 above,
  // all before this line) — everything below reads `planArtifact` /
  // `currentCriteria` / `verifyFixRecord` / `structureCheckFinal` but never
  // touches `verdict`, `iter.score*`, `iter.criteria*`, or re-invokes
  // `evaluateDoneGate` / `writeSprintOutcome`. A ruling can therefore only
  // change the PLAN (this sprint's `<n>-plan.json`, folded in by C4) and the
  // carry-over focus for the NEXT sprint — this sprint's own sealed verdict
  // and outcome file are structurally out of reach from this point on.
  //
  // `planArtifact` null (no structured plan — `source: "none"`, e.g. this
  // sprint's planSynthesis was pure unparsed prose) means C1 has no tasks to
  // select from either way, so the block is skipped outright: no record, no
  // model call, same as a disabled feature.
  if (state.planArtifact) {
    const itemDebateStartedAtIso = new Date().toISOString();
    let itemDebateStanceRows: CouncilStanceRow[] | undefined;
    try {
      const undebatedRecord = await readUndebatedGateRecord(runDir);
      itemDebateStanceRows = undebatedRecord?.stanceRows;
    } catch (err) {
      console.error(
        `[sprint-runner] could not read undebated-criteria stance rows for item-debate (sprint ${sprintN}, run ${ctx.runId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const itemDebateResult = yield* runItemDebate({
      plan: state.planArtifact,
      criteria: currentCriteria,
      stanceRows: itemDebateStanceRows,
      structureCheck: state.structureCheckFinal,
      verifyFix: state.verifyFixRecord ? { triggered: state.verifyFixRecord.triggered } : undefined,
      councilTopic,
      sessionModelId: ctx.sessionModelId,
      runId: ctx.runId,
      cwd,
      runDir,
      llm: productLlm,
      respondToQuestion: ctx.respondToQuestion,
      respondToPreflight: ctx.respondToPreflight,
      processMessageFn: ctx.processMessageFn ?? noopProcess,
      abortSignal: ctx.abortSignal,
    });

    // `stopReason === "disabled"` means MUONROI_IDEAL_ITEM_DEBATE=0 — no
    // record is written at all so a disabled sprint stays byte-identical to
    // one that never had this feature (see item-debate-runner.ts doc).
    if (itemDebateResult.stopReason !== "disabled") {
      const itemDebateRecord: SprintItemDebateRecord = {
        version: 1,
        sprintN,
        runId: ctx.runId,
        enabled: itemDebateResult.triggered,
        items: itemDebateResult.items,
        stopReason: itemDebateResult.stopReason,
        ...(itemDebateResult.leaderModelId ? { leaderModelId: itemDebateResult.leaderModelId } : {}),
        startedAt: itemDebateStartedAtIso,
        finishedAt: new Date().toISOString(),
        ...(itemDebateResult.errorMessage ? { errorMessage: itemDebateResult.errorMessage } : {}),
        // F3b — the degraded steps, so the artifact alone explains why no ruling exists.
        ...(itemDebateResult.degraded ? { degraded: itemDebateResult.degraded } : {}),
        // D6 — record the debate's own escalation outcome honestly: whenever
        // this fires for an item debate it is `auto: true` by construction
        // (sprintPlanningMode forces autoAcceptEscalation), so the artifact
        // itself explains a stalled-looking item without anyone guessing
        // whether an askcard was silently skipped.
        ...(itemDebateResult.escalation ? { escalation: itemDebateResult.escalation } : {}),
      };
      await writeSprintItemDebate(ctx.flowDir, ctx.runId, itemDebateRecord);

      if (itemDebateResult.triggered && itemDebateResult.items.length > 0) {
        try {
          const applied = applyItemDebateToPlanArtifact(state.planArtifact, itemDebateRecord);
          const persisted = await writeSprintPlanArtifact(ctx.flowDir, ctx.runId, applied.artifact);
          if (persisted) state.planArtifact = applied.artifact;
          const changedLines = applied.changes
            .filter((c) => c.changeKind !== "none" && c.ok)
            .map((c) => `[${c.itemId}] ${c.detail}`);
          const argued = itemDebateResult.items.map((it) => it.taskId ?? it.criterionId ?? "?").join(", ");
          const summary =
            `Argued ${itemDebateResult.items.length} item(s) (${argued})` +
            (changedLines.length > 0 ? ` — changed: ${changedLines.join("; ")}.` : " — no plan change.");
          yield { type: "content", content: `\n> [item-debate] ${summary}\n` };
          if (changedLines.length > 0) {
            const note = `\n\nItem-debate rulings for next sprint:\n${changedLines.map((l) => `- ${l}`).join("\n")}`;
            iter.nextFocus = `${iter.nextFocus ?? ""}${note}`;
          }
        } catch (err) {
          console.error(
            `[sprint-runner] applying the item-debate ruling failed (sprint ${sprintN}, run ${ctx.runId}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (itemDebateResult.stopReason === "degraded") {
        // F3b — surfaced, not applied: the rulings (none were requested) and the plan edits of a
        // degraded council never reach the plan, and the next sprint's focus says a rerun is owed.
        const note = itemDebateResult.errorMessage ?? "council degraded — rerun required";
        yield {
          type: "content",
          content: `\n> [item-debate] Sprint ${sprintN}'s per-item debate stopped: ${note}. No ruling was applied.\n`,
        };
        iter.nextFocus = `${iter.nextFocus ?? ""}\n\nItem-debate for sprint ${sprintN}: ${note}. Its rulings were NOT applied.`;
      } else if (itemDebateResult.stopReason === "error") {
        yield {
          type: "content",
          content: `\n> [item-debate] Sprint ${sprintN}'s per-item debate did not complete: ${itemDebateResult.errorMessage ?? "unknown error"}.\n`,
        };
      }
    }
  }

  return iter;
}
