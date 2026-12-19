/**
 * src/product-loop/sprint-step-judge.ts
 *
 * runSprint Step 6 (judge the criteria, evaluate the done-gate) and Step 7 (the CB-2
 * oscillation check with its one-shot EE-push retry bonus).
 * Moved verbatim out of runSprint (phase 2, docs/superpowers/plans/2026-12-19-sprint-runner-phase2.md).
 * Never imports ./sprint-runner.js.
 */

import { phaseDone, phaseStart } from "../council/phase-events.js";
import type { StreamChunk } from "../types/index.js";
import { readCriteria } from "./artifact-io.js";
import { CB2_oscillation } from "./circuit-breakers.js";
import { criterionIdFromText, judgeCriteriaAgainstVerify } from "./criteria-seed.js";
import { evaluateDoneGate } from "./done-gate.js";
import { buildJudgeDiffSummary } from "./sprint-plan-support.js";
import { emitSprintStage, type SprintEnv, type SprintState } from "./sprint-state.js";
import type { PlanStageResult } from "./sprint-step-plan.js";
import { loadVerifyFailureSignatures } from "./verify-failure-tracking.js";

// P3.7: track one-shot CB-2 retry bonus per run (keyed by runId).
// The Map is module-scoped so multiple sprints within the same run share state
// without touching DriverContext / IterationState shapes.
const _cb2RetryUsed = new Map<string, boolean>();

/** @internal Test-only: reset CB-2 retry state for a given runId. */
export function _resetCb2RetryUsed(runId: string): void {
  _cb2RetryUsed.delete(runId);
}

/** What Steps 6-7 hand the later steps. */
export interface JudgeStageResult {
  verdict: Awaited<ReturnType<typeof evaluateDoneGate>>;
  currentCriteria: Awaited<ReturnType<typeof readCriteria>>;
}

/**
 * Steps 6-7: judge the seeded criteria against verify + diff, evaluate the done-gate,
 * then halt (throw) on CB-2 oscillation unless the run's one-shot retry bonus applies.
 */
export async function* runJudgeStage(
  env: SprintEnv,
  state: SprintState,
  productLlm: PlanStageResult["productLlm"],
): AsyncGenerator<StreamChunk, JudgeStageResult, unknown> {
  const { sprintN, ctx, roleAssignments, history, phaseScope, cwd } = env;
  // ── Step 6: Read current criteria + judge stage ──────────────────────────
  yield { type: "content", content: `\n## Sprint ${sprintN} — Judgment\n` };
  const judgePhaseId = `sprint-${sprintN}-judgment`;
  const judgeStartedAt = Date.now();
  yield phaseStart({
    phaseId: judgePhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Judgment`,
    detail: "Done-gate evaluation",
    startedAt: judgeStartedAt,
  });
  // 2.5d — judgment stage entry
  emitSprintStage(ctx, sprintN, "judgment");
  // Plan-fidelity fix: judge the seeded acceptance criteria against what was
  // actually built (verify output + diff) BEFORE the done-gate reads them.
  // Without this the criteria stay "unmet" forever → score 0.00 and the gate can
  // never distinguish an on-plan sprint from a divergent one. Only upgrades on a
  // PASSing verify with concrete evidence (see judgeCriteriaAgainstVerify).
  try {
    const judgeModelId =
      roleAssignments.get("Reviewer")?.modelId ?? roleAssignments.get("PO")?.modelId ?? ctx.sessionModelId;
    const diffSummary = buildJudgeDiffSummary(cwd, sprintN, ctx.runId);
    const verifyOutputForJudge = (
      state.verifyResult.error?.trim() ? state.verifyResult.error : (state.verifyResult.output ?? "")
    ).trim();
    const { judged, total } = await judgeCriteriaAgainstVerify({
      flowDir: ctx.flowDir,
      runId: ctx.runId,
      llm: productLlm,
      modelId: judgeModelId,
      verifyVerdict: state.verifyVerdict,
      verifyOutput: verifyOutputForJudge,
      diffSummary,
    });
    if (total > 0) {
      yield {
        type: "content",
        content: `\n> [criteria] Judged ${judged}/${total} acceptance criteria as met/partial against verify+diff.\n`,
      };
    }
  } catch {
    /* non-critical — judging failure leaves criteria unmet (conservative) */
  }

  const currentCriteria = await readCriteria(ctx.flowDir, ctx.runId);

  // When a phaseScope is provided (subsystem E), evaluate the done-gate only
  // against criteria belonging to this phase. Full criteria are kept for
  // counter fields so telemetry reflects the whole spec, but the gate itself
  // sees only the scoped subset.
  let evalCriteria = currentCriteria;
  if (phaseScope && phaseScope.criteria.length > 0) {
    // N4(b): match on the SAME id derivation the seeder uses. Comparing raw
    // phase text to a Criterion.id silently missed every criterion longer than
    // ID_MAX_LEN (criterionIdFromText truncates and appends a hash), which would
    // have collapsed the scoped gate back to the permissive fallback below.
    const wanted = new Set(phaseScope.criteria.map((s) => criterionIdFromText(s).trim()));
    const filtered = currentCriteria.filter((c) => wanted.has(c.id.trim()));
    // Permissive fallback: if phase.successCriteria text doesn't map to any Criterion.id
    // (gray-areas headings are slugs, not verbatim spec text), fall back to full set
    // rather than collapse to zero. Phase boundary tracking happens in phase-runner via
    // sprintResult.criteriaMet/totalCriteria, not here.
    evalCriteria = filtered.length > 0 ? filtered : currentCriteria;
  }

  const verdict = await evaluateDoneGate({
    lastVerify: state.verifyResult,
    // Hand over the verdict the verify FLOOR already adjudicated. Without
    // this the gate re-parses `verifyResult` and sees only the sub-agent's
    // narration, so a floor upgrade (green exit codes, silent model) would be
    // discarded here and the sprint would still score `engineering_floor`.
    verifyVerdict: state.verifyVerdict,
    recipe: state.recipeFromVerify,
    criteria: evalCriteria,
    history,
    roleAssignments,
    doneThreshold: ctx.flags.doneThreshold,
    llm: productLlm,
    respondToPreflight: ctx.respondToPreflight,
    // P6: pass run location so done-gate condition #6 can read the
    // assumption ledger and block ship when high-confidence assumptions
    // remain unverified.
    flowDir: ctx.flowDir,
    runId: ctx.runId,
  });

  // P4-C: judgment phase complete — closing this row keeps the timeline tidy
  // even if CB-2 halts below (the halt is a separate event).
  yield phaseDone({
    phaseId: judgePhaseId,
    kind: "sprint_stage",
    label: `Sprint ${sprintN} — Judgment`,
    startedAt: judgeStartedAt,
  });

  // ── Step 7: CB-2 oscillation check (now we know this sprint's score) ─────
  const cb2History = history.map((h) => ({ score: h.score ?? h.scoreAfter ?? 0 })).concat([{ score: verdict.score }]);
  const cb2 = CB2_oscillation(cb2History, sprintN);
  if (cb2.halt) {
    // P3.7: one-shot CB-2 bypass when any signature has been pushed to EE
    // (count >= 3). Rationale: the EE judge-worker may promote the pattern
    // to T1; giving the runner one extra sprint lets the next PIL Layer 3
    // query pick up the warning and possibly escape the oscillation.
    const retryKey = ctx.runId;
    const retryAlreadyUsed = _cb2RetryUsed.get(retryKey) ?? false;
    if (!retryAlreadyUsed) {
      // Check if any signature has been pushed to EE (count >= 3)
      let anyPushed = false;
      try {
        const sigs = await loadVerifyFailureSignatures(ctx.flowDir, ctx.runId);
        anyPushed = Object.values(sigs).some((r) => r.count >= 3);
      } catch {
        /* fail-open: if we can't read, don't grant bonus */
      }
      if (anyPushed) {
        _cb2RetryUsed.set(retryKey, true);
        yield {
          type: "content",
          content: `\n> CB-2 oscillation detected but skipping halt (EE-push retry bonus consumed). delta_t=${cb2.delta_t.toFixed(3)}, delta_t-1=${cb2.delta_t_minus_1.toFixed(3)}\n`,
        };
      } else {
        throw new Error(
          `Halted by circuit breaker: oscillation detected (delta_t=${cb2.delta_t.toFixed(3)}, delta_t-1=${cb2.delta_t_minus_1.toFixed(3)})`,
        );
      }
    } else {
      throw new Error(
        `Halted by circuit breaker: oscillation detected (delta_t=${cb2.delta_t.toFixed(3)}, delta_t-1=${cb2.delta_t_minus_1.toFixed(3)})`,
      );
    }
  }

  return { verdict, currentCriteria };
}
