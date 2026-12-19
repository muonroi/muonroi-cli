/**
 * src/product-loop/sprint-step-adherence.ts
 *
 * runSprint Step 4c: the plan-adherence review gate (strong reviewer -> cheap fixer).
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { resolveLeaderModel } from "../council/leader.js";
import { phaseDone, phaseStart } from "../council/phase-events.js";
import { readSprintPlanArtifact, writeSprintAdherence, writeSprintPlanArtifact } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { idealTrace } from "./ideal-trace.js";
import { runPlanAdherenceReview } from "./plan-adherence-review.js";
import {
  applyTaskVerdictsToPlanArtifact,
  buildAdherenceRecord,
  buildDisabledAdherenceRecord,
  buildErrorAdherenceRecord,
} from "./sprint-plan-support.js";
import type { SprintEnv, SprintState } from "./sprint-state.js";

/**
 * Step 4c: review the diff against the plan, fold the per-task verdicts into
 * `state.planArtifact`, and carry residual deviations and unfinished tasks in `state`.
 * Never halts; always writes `sprints/<n>-adherence.json`.
 */
export async function* runAdherenceStage(
  env: SprintEnv,
  state: SprintState,
  planSynthesis: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sprintN, ctx, cwd } = env;
  // ── Step 4c: Plan-adherence review gate (strong reviewer → cheap fixer) ────
  // A high-tier reviewer checks the diff against the approved plan; deviations are
  // handed to a lower-tier fixer and re-reviewed (bounded). Opt out with
  // MUONROI_IDEAL_ADHERENCE_REVIEW=0. Never halts — verify + the criteria done-gate
  // remain the hard gates; this tightens plan fidelity before verification so a
  // cheap implementer's divergence is caught and corrected, not shipped.
  // Only pass tasks into a task-aware review when the artifact actually named
  // some (`source !== "none"`) — an empty/absent array falls the review back
  // to the legacy plan-text-only path, unchanged.
  const adherenceTasks =
    state.planArtifact && state.planArtifact.source !== "none" && state.planArtifact.tasks.length > 0
      ? state.planArtifact.tasks
      : undefined;
  if (ctx.runIsolatedTask && planSynthesis.trim() && process.env.MUONROI_IDEAL_ADHERENCE_REVIEW !== "0") {
    const adhPhaseId = `sprint-${sprintN}-adherence`;
    const adhStartedAt = Date.now();
    const adhStartedAtIso = new Date(adhStartedAt).toISOString();
    yield phaseStart({
      phaseId: adhPhaseId,
      kind: "sprint_stage",
      label: `Sprint ${sprintN} — Plan-adherence review`,
      startedAt: adhStartedAt,
    });
    try {
      const reviewModelId = process.env.MUONROI_IDEAL_REVIEW_MODEL?.trim() || resolveLeaderModel(ctx.sessionModelId);
      const verdict = yield* runPlanAdherenceReview({
        sprintN,
        planSynthesis,
        cwd,
        reviewModelId,
        fixModelId: ctx.sessionModelId,
        runIsolatedTask: ctx.runIsolatedTask,
        // No default round ceiling (user decision: `/ideal` has no limits); the
        // review ends on approval or when a fix round makes no progress. An
        // explicit MUONROI_IDEAL_ADHERENCE_ROUNDS is still honoured.
        maxRounds: process.env.MUONROI_IDEAL_ADHERENCE_ROUNDS
          ? Number.parseInt(process.env.MUONROI_IDEAL_ADHERENCE_ROUNDS, 10) || undefined
          : undefined,
        ...(adherenceTasks ? { tasks: adherenceTasks } : {}),
      });
      idealTrace("sprint.adherence.after", {
        runId: ctx.runId,
        sprintN,
        rounds: verdict.rounds,
        adherent: verdict.adherent,
        deviations: verdict.deviations.length,
      });
      if (!verdict.adherent) state.residualPlanDeviations = verdict.deviations;
      // S3b — fold the reviewer's per-task verdicts back into
      // sprints/<n>-plan.json (status/evidence/touchedTargets) and carry
      // unfinished task ids+titles into this sprint's nextFocus (Step 9).
      // Best-effort: a write failure is logged and the sprint continues —
      // losing this update must never break `/ideal`, same as the S3a build.
      if (verdict.taskVerdicts && verdict.taskVerdicts.length > 0) {
        try {
          const baseArtifact = state.planArtifact ?? (await readSprintPlanArtifact(ctx.flowDir, ctx.runId, sprintN));
          if (baseArtifact) {
            const updatedArtifact = applyTaskVerdictsToPlanArtifact(baseArtifact, verdict.taskVerdicts);
            const persisted = await writeSprintPlanArtifact(ctx.flowDir, ctx.runId, updatedArtifact);
            if (persisted) {
              state.planArtifact = updatedArtifact;
            } else {
              console.error(
                `[sprint-runner] could not persist task-verdict statuses for sprint ${sprintN} (run ${ctx.runId})`,
              );
            }
          }
        } catch (err) {
          console.error(
            `[sprint-runner] applying plan-adherence task verdicts failed (sprint ${sprintN}, run ${ctx.runId}): ${(err as Error).message}`,
          );
        }
        state.unfinishedTasks = verdict.taskVerdicts
          .filter((v) => !v.done)
          .map((v) => ({ id: v.taskId, title: v.title }));
      }
      await writeSprintAdherence(
        ctx.flowDir,
        ctx.runId,
        buildAdherenceRecord({
          sprintN,
          runId: ctx.runId,
          reviewModelId,
          fixModelId: ctx.sessionModelId,
          verdict,
          startedAt: adhStartedAtIso,
        }),
      );
    } catch (err) {
      console.error(`[sprint-runner] plan-adherence review failed (sprint ${sprintN}): ${(err as Error).message}`);
      await writeSprintAdherence(
        ctx.flowDir,
        ctx.runId,
        buildErrorAdherenceRecord({ sprintN, runId: ctx.runId, startedAt: adhStartedAtIso, error: err }),
      );
    } finally {
      yield phaseDone({
        phaseId: adhPhaseId,
        kind: "sprint_stage",
        label: `Sprint ${sprintN} — Plan-adherence review`,
        startedAt: adhStartedAt,
      });
    }
  } else {
    await writeSprintAdherence(ctx.flowDir, ctx.runId, buildDisabledAdherenceRecord({ sprintN, runId: ctx.runId }));
  }
}
