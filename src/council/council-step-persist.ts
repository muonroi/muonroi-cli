/**
 * Council step R11 — the record.
 *
 * ONE job: build the council's memory record (participants, stances, synthesis,
 * confidence, degraded steps, cost, budget stop), hand it to the caller, and persist
 * the outcome — session messages + the council_summary row (never under sprint
 * planning's run id) and decisions.lock.md (never for a degraded council). Stops,
 * without persisting, when the user cancelled.
 */
import { idealTrace } from "../product-loop/ideal-trace.js";
import { appendSystemMessage, logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index.js";
import type { CouncilRunEnv, CouncilRunState, CouncilStepResult } from "./council-run-state.js";
import type { CouncilBrief } from "./council-step-brief.js";
import type { CouncilDebatePlanResult } from "./council-step-debate-plan.js";
import type { CouncilPanel } from "./council-step-roster.js";
import { detectOutOfStackProposals, writeDecisionsLock } from "./decisions-lock.js";
import { capConfidenceForDegraded, degradedPhases, hasDegradingStep, recoveredPhases } from "./degraded.js";
import type { DebateState } from "./types.js";

export async function* runPersistStep(
  env: CouncilRunEnv,
  state: CouncilRunState,
  panel: CouncilPanel,
  brief: CouncilBrief,
  debatePlanStep: CouncilDebatePlanResult,
  debateState: DebateState,
  topic: string,
): AsyncGenerator<StreamChunk, CouncilStepResult<object>, unknown> {
  const { sessionId, options, stats, budgetGuard, councilCostNow, userAborted, terminalDone, degraded } = env;
  const { leaderResolution, leaderModelId } = panel;
  const { spec } = brief;
  const { debatePlan } = debatePlanStep;
  // Detached councils have no session row. Emit the same actual participants,
  // stances and round contributions to the host before optional DB persistence.
  const evidenceDensityPersist = debateState.finalEvidenceDensity ?? 0;
  const confidenceLevelPersist: "high" | "medium" | "low" = capConfidenceForDegraded(
    evidenceDensityPersist >= 0.6 ? "high" : evidenceDensityPersist >= 0.3 ? "medium" : "low",
    degraded,
  );
  const recordCost = councilCostNow();
  const recordBudgetStop = budgetGuard.stop();
  // F3b — hand the same steps to callers that pass `councilStats` but no `onCouncilRecord`
  // (the /ideal sprint planning and item-debate councils), so they can refuse a degraded run.
  stats.degraded = [...degraded];
  const councilRecord: import("./types.js").CouncilMemoryRecord = {
    topic,
    spec,
    debatePlan,
    leaderModel: leaderModelId,
    participants: debateState.active.map((a) => ({ role: a.role, model: a.model, stance: a.stance })),
    finalPositions: debateState.active.map((a) => ({ role: a.role, position: a.position })),
    archive: debateState.archive ?? [],
    synthesis: state.synthesisText,
    confidence: {
      level: confidenceLevelPersist,
      evidenceDensity: evidenceDensityPersist,
      rounds: debateState.roundCount,
    },
    degraded: [...degraded],
    ...(state.panelTierDecision ? { panelTierPolicy: state.panelTierDecision } : {}),
    ...(state.criticIsAuthor ? { criticIsAuthor: state.criticIsAuthor } : {}),
    // T-obs — the grounding-verify citation check, auditable after the run.
    ...(debateState.groundingVerify ? { groundingVerify: debateState.groundingVerify } : {}),
    // FC3 — what this council spent, and the optional work the budget skipped. A budget
    // stop is NOT a degraded step: `degraded` above is untouched by it.
    cost: recordCost,
    ...(recordBudgetStop ? { budgetStop: recordBudgetStop } : {}),
    stats: { calls: stats.calls, durationMs: Date.now() - stats.startMs, phases: stats.phases },
    timestamp: new Date().toISOString(),
  };
  if (options?.onCouncilRecord && !userAborted()) await options.onCouncilRecord(councilRecord);
  idealTrace("council.persist.start", {
    sessionId,
    hasOutcome: !!state.outcome,
    postDebateAction: state.postDebateAction,
  });
  if (userAborted()) {
    stats.bailReason = { kind: "aborted", detail: "Council cancelled before persistence." };
    yield* terminalDone();
    return { halted: true };
  }
  // ── Persist outcome ─────────────────────────────────────────────────────────
  if (sessionId) {
    try {
      // Skip session-scoped persistence in sprintPlanningMode: messages /
      // interaction_logs FK-reference sessions(id), but the sprint-planning caller
      // passes the product-RUN id (no session row) → "FOREIGN KEY constraint
      // failed" on the FIRST write, which under the catch below previously aborted
      // the whole block — silently taking writeDecisionsLock down with it. The
      // file-based decisions.lock still writes below (outside this guard).
      if (!options?.sprintPlanningMode) {
        if (state.outcome) {
          const agreedLine = state.outcome.agreed?.length ? `\nAgreed: ${state.outcome.agreed.join("; ")}` : "";
          const recLine = state.outcome.recommendation ? `\nRecommendation: ${state.outcome.recommendation}` : "";
          appendSystemMessage(
            sessionId,
            `[Council Decision]\nTopic: ${topic}\n${state.outcome.summary}${agreedLine}${recLine}`,
          );
          appendSystemMessage(sessionId, `[Council Outcome]\n${JSON.stringify(state.outcome)}`);
        }
        appendSystemMessage(sessionId, `[Council Memory] ${JSON.stringify(councilRecord)}`);

        // Forensics-friendly summary row in interaction_logs. The full
        // [Council Memory] system message above is great for context replay but
        // can't be queried — `usage forensics` reads interaction_logs only.
        // Excerpts are capped to keep metadata_json small (~2-4KB per run).
        const stancesForLog = debateState.active.slice(0, 8).map((a) => ({
          role: a.role,
          model: a.model,
          stanceName: a.stance?.name,
          finalPositionExcerpt: (a.position ?? "").slice(0, 400),
        }));
        logInteraction(sessionId, "council", {
          eventSubtype: "council_summary",
          model: leaderModelId,
          durationMs: Date.now() - stats.startMs,
          data: {
            topic,
            roundCount: debateState.roundCount,
            participantCount: debateState.active.length,
            stances: stancesForLog,
            synthesisExcerpt: state.synthesisText.slice(0, 1500),
            evidenceDensity: evidenceDensityPersist,
            confidenceLevel: confidenceLevelPersist,
            degradedPhases: degradedPhases(degraded),
            recoveredPhases: recoveredPhases(degraded),
            ...(debateState.groundingVerify ? { groundingVerify: debateState.groundingVerify } : {}),
            cost: recordCost,
            ...(recordBudgetStop ? { budgetStop: recordBudgetStop } : {}),
            recommendation: state.outcome?.recommendation?.slice(0, 400) ?? null,
            agreedCount: state.outcome?.agreed?.length ?? 0,
          },
        });
      }

      // C2: Persist decisions.lock.md to the run directory so sprint-runner
      // can inject locked decisions into the implementation prompt.
      // I1 — a degraded council's synthesis must not become the locked decisions the sprint
      // implements against (or overwrite a healthy lock a resumed sprint would reuse).
      if (options?.runDir && hasDegradingStep(degraded)) {
        console.error(
          `[council] decisions.lock.md NOT written: council degraded (${degradedPhases(degraded).join(", ")}) — rerun required`,
        );
        idealTrace("council.persist.writeDecisionsLock.skippedDegraded", { sessionId, runDir: options.runDir });
      } else if (options?.runDir) {
        const rejectedProposals = detectOutOfStackProposals(state.synthesisText, spec);
        idealTrace("council.persist.writeDecisionsLock.before", { sessionId, runDir: options.runDir });
        await writeDecisionsLock({
          runId: sessionId,
          runDir: options.runDir,
          spec,
          timestamp: new Date().toISOString(),
          // Role → model provenance. Under sprintPlanningMode the [Council
          // Memory] record above is skipped entirely (FK guard, see :2851), so
          // this file is the ONLY artifact that can answer "which role ran the
          // model I am looking at in the billing table". Both halves are passed
          // straight from the resolver / debate state — never re-derived here.
          leader: {
            modelId: leaderResolution.modelId,
            ...(leaderResolution.promotedFrom ? { promotedFrom: leaderResolution.promotedFrom } : {}),
            ...(leaderResolution.defaulted ? { defaulted: leaderResolution.defaulted } : {}),
          },
          participants: debateState.active.map((a) => ({
            role: a.role,
            model: a.model,
            stance: a.stance,
            position: a.position,
          })),
          synthesisExcerpt: state.synthesisText.slice(0, 2000),
          rejectedProposals: rejectedProposals.length > 0 ? rejectedProposals : undefined,
        }).catch((err) => {
          // writeDecisionsLock logs its own errors and returns false; this guard
          // only fires on an unexpected throw — log it (No-Silent-Catch), never break council.
          console.error(`[council] decisions.lock write guard caught: ${(err as Error)?.message}`);
        });
        idealTrace("council.persist.writeDecisionsLock.after", { sessionId });
      }
    } catch (err) {
      // Persistence is best-effort (session-message / interaction-log writes),
      // but log so a storage fault is not mistaken for a hang in blocker-5
      // forensics.
      console.error(`[council] outcome persistence failed: ${(err as Error)?.message}`);
      idealTrace("council.persist.threw", { sessionId, err: (err as Error)?.message });
    }
  }
  idealTrace("council.persist.done", { sessionId });
  return { halted: false };
}
