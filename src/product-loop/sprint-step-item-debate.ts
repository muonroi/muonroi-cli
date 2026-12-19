/**
 * src/product-loop/sprint-step-item-debate.ts
 *
 * runSprint C5: the per-item debate over the few plan items worth arguing, after the
 * sprint's verdict is sealed.
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { type SprintItemDebateRecord, writeSprintItemDebate, writeSprintPlanArtifact } from "../flow/run-artifacts.js";
import type { CouncilStanceRow, StreamChunk } from "../types/index.js";
import { applyItemDebateToPlanArtifact } from "./item-debate-apply.js";
import { runItemDebate } from "./item-debate-runner.js";
import type { SprintEnv, SprintState } from "./sprint-state.js";
import type { JudgeStageResult } from "./sprint-step-judge.js";
import type { PlanStageResult } from "./sprint-step-plan.js";
import type { IterationState } from "./types.js";
import { readUndebatedGateRecord } from "./undebated-criteria-gate.js";

/**
 * C5: argue the selected plan items, persist the record, and apply the rulings to the
 * plan artifact (`state.planArtifact`) and the next sprint's focus (`iter.nextFocus`).
 */
export async function* runItemDebateStage(
  env: SprintEnv,
  state: SprintState,
  iter: IterationState,
  currentCriteria: JudgeStageResult["currentCriteria"],
  councilTopic: string,
  productLlm: PlanStageResult["productLlm"],
): AsyncGenerator<StreamChunk, void, unknown> {
  const { sprintN, ctx, runDir, cwd, noopProcess } = env;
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
}
