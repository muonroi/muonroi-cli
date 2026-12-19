/**
 * runDebate's finalize step.
 *
 * One job: close a debate that has left its round loop — the leader's closing
 * verdict on unmet criteria, the post-loop grounding pass, the budget note, the
 * cumulative evidence density, a closing summary (with a deterministic
 * fallback), checkpoint + steering cleanup — and return the DebateState.
 */
import { clearCouncilSteer } from "../state/council-steer.js";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { deleteDebateCheckpoint } from "./debate-checkpoint.js";
import {
  computeEvidenceDensity,
  countCitations,
  countUnverified,
  diagnoseUnmetRemedy,
  leaderConductorEnabled,
  shortCriterion,
  zeroEngagementCriteria,
} from "./debate-conductor.js";
import { runGroundingVerifyPass } from "./debate-grounding-pass.js";
import type { DebateLoopEnv, DebateRunState } from "./debate-run-state.js";
import { resolveDebateSummary } from "./debate-summary.js";
import { pickCouncilTaskModel } from "./leader.js";
import { tracedGenerate } from "./llm.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import { buildRoundSummaryPrompt } from "./prompts.js";
import type { DebateState } from "./types.js";

export async function* runFinalizeStep(
  env: DebateLoopEnv,
  state: DebateRunState,
): AsyncGenerator<StreamChunk, DebateState, unknown> {
  const {
    spec,
    config,
    llm,
    leaderModelId,
    costAware,
    budget,
    debateLanguage,
    active,
    exchangeLogs,
    archive,
    panelLedger,
    effectiveCeiling,
    debateStartedAt,
  } = env;
  // B4 leader remedy: the debate has ended — via leader stop, convergence, or
  // budget exhaustion (after auto-remedy exhausted the ceiling). If pinned
  // criteria remain unmet, the leader emits a visible closing verdict that
  // DIAGNOSES why it stopped and gives an actionable next move, instead of
  // letting synthesis proceed as if the outcome were fully achieved (the "3/5 →
  // stop, synthesize as if done" gap). When the user was consulted (B4
  // escalation) and chose to accept/rescope, the remedy reflects that decision
  // instead of a generic "re-run" shrug.
  if (leaderConductorEnabled() && spec.successCriteria.length > 0) {
    const unmet = spec.successCriteria.filter((_, i) => !state.lastCriteriaMet[i]);
    if (unmet.length > 0) {
      const atCeiling = state.maxRounds >= effectiveCeiling;
      const stuck = state.roundsSinceProgress >= 2;
      const remedy =
        state.escalation?.action === "accept"
          ? "you accepted these as open — synthesis proceeds with them noted as unresolved."
          : state.escalation?.action === "rescope"
            ? "you asked to narrow the scope — re-run the council on just these criteria with a tighter problem statement."
            : diagnoseUnmetRemedy({
                stuck,
                atCeiling,
                effectiveCeiling,
                roundsSinceProgress: state.roundsSinceProgress,
                // Only "exhausted" when the extra round was actually spent AND
                // the criteria it targeted are still untouched. C2b fix —
                // `lastRoundOwnDeferred`, not the carried `lastCriteriaDeferred`
                // (see its declaration above): this gate needs the LAST round's
                // own verdict, not whichever round first marked it deferred.
                coverageExhausted:
                  state.coverageExtensionUsed &&
                  zeroEngagementCriteria(state.lastStanceRows, state.lastRoundOwnDeferred).length > 0,
              });
      yield {
        type: "council_message" as const,
        councilMessage: {
          kind: "leader" as const,
          phase: "verdict" as const,
          speaker: { role: "Leader", model: leaderModelId },
          text:
            `Debate ended with ${unmet.length} of ${spec.successCriteria.length} criteri` +
            `${unmet.length === 1 ? "on" : "a"} still unmet: ${unmet.map((c) => shortCriterion(c, 56)).join("; ")}. ` +
            `Synthesis notes these as open — ${remedy}`,
        },
      };
    }
  }

  // Compute cumulative evidence density across the WHOLE debate, not just
  // the leader's last per-round evaluation. Citations are concentrated in
  // early rounds (when partners have fresh fact-claims to verify) while
  // late rounds are mostly opinion convergence. Using only the last round's
  // slice (as lastEvidenceDensity does) reports 0.00 even when the debate
  // actually produced [CONFIRMED via …] tags earlier — that's the bug
  // session ea13da132dec hit despite 2 real web_fetch citations.
  // #3 — grounding-verify. S1c: normally already run (once) before the final
  // round evaluation inside the loop; this call covers a debate that ended
  // BEFORE its planned last round (leader stop, convergence, failed rounds),
  // so its rows still reach synthesis. No-op when the pass already ran.
  yield* runGroundingVerifyPass(env, state, "post");
  const budgetStop = budget?.stop();
  if (budgetStop) {
    yield {
      type: "content",
      content: `\n> Council budget $${budgetStop.budgetUsd.toFixed(2)} exceeded at $${budgetStop.atUsd.toFixed(2)} — skipped optional work (${budgetStop.skipped.join(", ")}); going to synthesis.\n`,
    };
  }

  const fullExchangeText =
    [...exchangeLogs.values()].flat().join("\n\n") +
    (state.groundingVerifyText ? `\n\n${state.groundingVerifyText}` : "");
  const cumulativeDensity = computeEvidenceDensity(fullExchangeText);
  // Prefer cumulative when it exceeds the leader's last-round measurement —
  // we don't want a converged final round (which has fewer fact-claims to
  // tag) to wipe out evidence work done earlier in the debate.
  const finalEvidenceDensity = Math.max(cumulativeDensity, state.lastEvidenceDensity ?? 0);
  // Count of claims participants explicitly TAGGED ([CONFIRMED]/[REFUTED]/
  // [UNVERIFIED]) across the whole debate. Lets the confidence badge tell
  // "measured 0% grounding" apart from "no tags emitted → not measurable"
  // (session de4bafe5ecb7: substantive debate, zero tags → misleading 0%).
  const finalTaggedClaims = countCitations(fullExchangeText) + countUnverified(fullExchangeText);

  // F9 root fix — `runningSummary` is only produced as an INTER-round summary
  // (`if (round < maxRounds)` above), so a debate that ends on its final/only
  // round, or stops early after round 1, returns an empty summary — and the
  // /ideal research artifacts (research.md, delegations.md) silently lose the
  // whole debate. Generate a real closing summary from the full exchange when
  // none exists; if there were no discussion rounds (openings-only) or the
  // model call fails, fall back to a deterministic synthesis from the
  // participants' positions so the returned state is never emptily summarized.
  if (!state.runningSummary.trim()) {
    const exchangeTurns = [...exchangeLogs.values()].flat();
    if (exchangeTurns.length > 0) {
      const closeId = "phase:summary-final";
      const closeStart = Date.now();
      yield phaseStart({ phaseId: closeId, kind: "summary", label: "Closing summary" });
      try {
        const { system, prompt } = buildRoundSummaryPrompt(
          exchangeTurns.slice(-6).join("\n\n"),
          spec.problemStatement,
          state.roundCount,
          debateLanguage,
          spec,
        );
        const summaryModel = pickCouncilTaskModel("round_summary", leaderModelId, costAware);
        state.runningSummary = yield* tracedGenerate(llm, {
          phase: "summary",
          label: "Summarizing the debate",
          modelId: costAware ? summaryModel : active[0].model,
          system,
          prompt,
          maxTokens: 512,
        });
        yield phaseDone({ phaseId: closeId, kind: "summary", label: "Closing summary", startedAt: closeStart });
      } catch (err) {
        // Falls through to the deterministic summary below.
        logger.warn("orchestrator", "[council] closing summary failed, using the deterministic summary", {
          error: describeError(err).message,
        });
        yield phaseDone({
          phaseId: closeId,
          kind: "summary",
          label: "Closing summary",
          startedAt: closeStart,
          detail: "skipped",
        });
      }
    }
    // Deterministic backstop: openings-only debates (no exchange turns) or a
    // failed/empty closing-summary call still yield a non-empty summary.
    if (!state.runningSummary.trim()) {
      state.runningSummary = resolveDebateSummary({ runningSummary: state.runningSummary, active, archive });
    }
  }

  // C — the debate reached synthesis (normal completion or user-cancel fall-
  // through), so the checkpoint is obsolete. A mid-round THROW never reaches
  // here, leaving the checkpoint for the loop-driver retry / resume path.
  if (config.checkpointDir) {
    await deleteDebateCheckpoint(config.checkpointDir);
  }
  // Drop this run's steering so a later debate in the same process starts clean
  // — a leftover "force convergence" would silently end the NEXT debate at
  // round 1.
  clearCouncilSteer(config.runId);

  return {
    spec,
    exchangeLogs,
    runningSummary: state.runningSummary,
    roundCount: state.roundCount,
    researchFindings: state.researchFindings,
    active,
    archive,
    finalEvidenceDensity,
    finalTaggedClaims,
    verifiedEvidence: state.verifiedEvidence,
    groundingVerify: state.groundingVerifyTrace,
    ...(budgetStop ? { budgetStop } : {}),
    escalation: state.escalation,
    // F1 — expose the last successful round's criteria alignment so the
    // post-debate card can frame an unmet outcome as provisional. Undefined when
    // no round eval ever produced a criteria status (card treats as all-unmet).
    finalCriteriaMet: state.lastCriteriaMet.length > 0 ? state.lastCriteriaMet : undefined,
    finalCriteriaDeferred: state.lastCriteriaDeferred.length > 0 ? state.lastCriteriaDeferred : undefined,
    // S8 — run receipt inputs. The ledger is snapshotted (not the live object)
    // so a later mutation cannot rewrite what the card already reported.
    panelLedger: panelLedger.snapshot(),
    elapsedMs: Date.now() - debateStartedAt,
    finalStanceRows: state.lastStanceRows.length > 0 ? state.lastStanceRows : undefined,
  };
}
