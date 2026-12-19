/**
 * Council step R9 — the synthesis.
 *
 * ONE job: synthesize the debate into the council's outcome (written to the run
 * state), report degraded / recovered leader steps where the verdict is read, build
 * the outcome envelope (trust level + visibility note), and stop when the user
 * cancelled or a contract council's synthesis failed.
 */
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { summarizeCriteriaOutcome } from "./council-post-debate.js";
import type { CouncilRunEnv, CouncilRunState, CouncilStepResult } from "./council-run-state.js";
import type { CouncilBrief } from "./council-step-brief.js";
import type { CouncilDebatePlanResult } from "./council-step-debate-plan.js";
import type { CouncilLaunch } from "./council-step-launch.js";
import type { CouncilPanel } from "./council-step-roster.js";
import { degradingSteps, formatDegradedLine, formatRecoveredLine, hasDegradingStep } from "./degraded.js";
import { logCouncilInteraction } from "./interaction-sink.js";
import { runPlanning } from "./planner.js";
import type { DebateState, PhaseOutcomeEnvelope } from "./types.js";
import { buildPhaseOutcomeEnvelope } from "./types.js";

export async function* runSynthesisStep(
  env: CouncilRunEnv,
  state: CouncilRunState,
  panel: CouncilPanel,
  brief: CouncilBrief,
  debatePlanStep: CouncilDebatePlanResult,
  launch: CouncilLaunch,
  debateState: DebateState,
  topic: string,
): AsyncGenerator<StreamChunk, CouncilStepResult<{ outcomeEnvelope: PhaseOutcomeEnvelope }>, unknown> {
  const {
    sessionId,
    respondToPreflight,
    options,
    stats,
    interactionSessionId,
    llm,
    userAborted,
    terminalDone,
    degraded,
    contractLanguage,
  } = env;
  const { leaderModelId } = panel;
  const { spec, pilCtx } = brief;
  const { debatePlan } = debatePlanStep;
  const { launchParticipants } = launch;
  // ── Phase D: Plan ───────────────────────────────────────────────────────────
  const planStart = Date.now();
  const planGen = runPlanning(
    debateState,
    spec,
    debateState.active,
    leaderModelId,
    respondToPreflight,
    llm,
    debatePlan,
    pilCtx?.outputStyle ?? undefined, // CQ-18: propagate outputStyle
    undefined,
    undefined,
    options?.synthesisOutputContract,
    contractLanguage,
  );

  let planResult: IteratorResult<
    StreamChunk,
    {
      outcome: import("./types.js").EnhancedCouncilOutcome | null;
      plan: import("./types.js").ActionPlan | null;
      synthesisText: string;
      synthesisFailReason?: string;
    }
  >;
  do {
    planResult = await planGen.next();
    if (!planResult.done && planResult.value) {
      yield planResult.value;
    }
  } while (!planResult.done);
  if (userAborted()) {
    stats.bailReason = { kind: "aborted", detail: "Council cancelled during synthesis." };
    yield* terminalDone();
    return { halted: true };
  }
  ({ outcome: state.outcome, plan: state.plan, synthesisText: state.synthesisText } = planResult.value);
  // F3 — say it where the verdict is read. Every leader control step has run by
  // now (panel, research need, plan, round evals), so the list is complete.
  if (degraded.length > 0) {
    logger.warn("orchestrator", "[council] leader control steps fell back", {
      leaderModelId,
      degraded,
    });
  }
  if (hasDegradingStep(degraded)) {
    yield {
      type: "content",
      content:
        `\n> **${formatDegradedLine(degraded)}** — leader control step(s) fell back to defaults; confidence is capped at low ` +
        `and this verdict does not count as plan admission. Re-run when the leader is healthy.\n` +
        degradingSteps(degraded)
          .map((d) => `>   - ${d.phase}: ${d.reason}`)
          .join("\n") +
        "\n",
    };
  }
  const recoveredLine = formatRecoveredLine(degraded);
  if (recoveredLine) {
    // Informational: a conservative default or a stand-in model covered the step.
    yield {
      type: "content",
      content:
        `\n> ${recoveredLine} — a leader step failed and was covered (conservative default or another model); ` +
        `confidence and admission are unaffected.\n` +
        degraded
          .filter((d) => d.severity === "recovered")
          .map((d) => `>   - ${d.phase}: ${d.reason}`)
          .join("\n") +
        "\n",
    };
  }
  state.synthesisFailReason = planResult.value.synthesisFailReason;
  if (options?.synthesisOutputContract?.trim() && state.synthesisFailReason) {
    stats.bailReason = { kind: "empty-synthesis", detail: state.synthesisFailReason };
    yield { type: "error", content: `Council synthesis failed: ${state.synthesisFailReason}` };
    yield* terminalDone();
    return { halted: true };
  }
  const criteriaOutcome = summarizeCriteriaOutcome(
    spec.successCriteria,
    debateState.finalCriteriaMet,
    debateState.finalCriteriaDeferred,
  );
  const outcomeEnvelope: PhaseOutcomeEnvelope = buildPhaseOutcomeEnvelope({
    outcome: state.outcome,
    synthesisFailReason: state.synthesisFailReason,
    participantCount: launchParticipants.length,
    activeCount: debateState.active.length,
    evidenceDensity: debateState.finalEvidenceDensity,
    taggedClaims: debateState.finalTaggedClaims,
    unmetCriteriaCount: criteriaOutcome.unmetLabels.length,
    acceptedEscalation: debateState.escalation?.action === "accept",
  });
  if (outcomeEnvelope.visibilityMessage) {
    yield { type: "content", content: `\n> ${outcomeEnvelope.visibilityMessage}\n` };
    if (state.synthesisText.trim() && !options?.synthesisOutputContract?.trim()) {
      state.synthesisText = `${state.synthesisText}\n\n## Decision Quality\n- ${outcomeEnvelope.visibilityMessage}`;
    }
  }
  stats.phases.push({ name: "planning", durationMs: Date.now() - planStart });

  // Log interaction: synthesis
  logCouncilInteraction(
    interactionSessionId,
    "council",
    {
      eventSubtype: "synthesis",
      model: leaderModelId,
      durationMs: Date.now() - planStart,
      data: { topic, roundCount: debateState.roundCount, participantCount: debateState.active.length },
    },
    { runId: sessionId },
  );
  return { halted: false, outcomeEnvelope };
}
