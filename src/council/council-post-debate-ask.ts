/**
 * Post-debate question (step R10b).
 *
 * ONE job: ask the post-debate question (or auto-lock it under sprint planning) and
 * resolve the answer through its gates — Esc vs empty submit, the degraded-run
 * implement refusal, the outcome-envelope transition gate — then echo it and classify
 * it: a known action, or follow-up text (and the topic a bare follow-up pick implies).
 */
import { idealTrace } from "../product-loop/ideal-trace.js";
import type { StreamChunk } from "../types/index.js";
import type { PostDebateCard } from "./council-post-debate-card.js";
import type { CouncilPostDebateContext } from "./council-run-state.js";
import { formatDegradedLine } from "./degraded.js";
import { COUNCIL_ANSWER_DISMISSED, resolvePhaseOutcomeTransition } from "./types.js";

/** The resolved answer and how the routes should read it. */
export interface PostDebateAnswer {
  answer: string;
  isFollowupText: boolean;
  /** The follow-up a bare `ask_followup` pick asks; "" for any other answer. */
  followupTopic: string;
}

export async function* askPostDebate(
  ctx: CouncilPostDebateContext,
  card: PostDebateCard,
): AsyncGenerator<StreamChunk, PostDebateAnswer, unknown> {
  const { env, state, outcomeEnvelope } = ctx;
  const { sessionId, respondToQuestion, options, degraded } = env;
  const {
    refinementTopics,
    questionId,
    hasEmptySections,
    synthesisFailed,
    critOutcome,
    inconclusive,
    baseOptions,
    defaultIndex,
    degradedRerunPinned,
    dissent,
    recommendReason,
    runReceipt,
    costLine,
    confidenceBadge,
    confidenceReason,
    headerBlock,
  } = card;
  let answer: string;
  if (options?.sprintPlanningMode) {
    // Blocker 4/5 fix: no interactive post-debate menu inside automated
    // per-sprint planning. Presenting it stranded the sprint before
    // implementation — picking "Save & Exit" ended the run with no Sprint
    // Implementation, and "Refine" (the default) looped back into more
    // debate. Auto-lock the synthesized plan and hand control back to the
    // sprint runner. The actual auto-lock branch below is gated on
    // `options?.sprintPlanningMode`, not on this value, so any build action
    // works here — "implement" is the sole one left after `generate_plan`
    // was removed as a dead alias (2026-08-04).
    answer = "implement";
    idealTrace("council.postDebate.autoLock", { sessionId });
    yield {
      type: "content",
      content:
        "\n> Sprint plan synthesized — auto-locked and handed to the sprint runner " +
        "(the product plan was already approved at the /ideal preflight).\n",
    };
  } else {
    yield {
      type: "council_question",
      content: headerBlock,
      councilQuestion: {
        questionId,
        phase: "post-debate",
        question: synthesisFailed
          ? "Synthesis did not produce a structured outcome. How do you want to recover?"
          : inconclusive
            ? `${critOutcome.metCount}/${critOutcome.total} success criteria met — the outcome is provisional. Keep working the unmet criteria, or save it as-is?`
            : hasEmptySections
              ? `The debate left ${refinementTopics.length} area(s) unresolved. Refine them or save the current outcome?`
              : "What would you like to do next?",
        context:
          // S8 — the run receipt leads, because "what did that cost me and
          // what did it get me" is the first thing users ask after a debate,
          // and until now it was nowhere on this card.
          (runReceipt ? `${runReceipt}\n` : "") +
          (costLine ? `${costLine}\n` : "") +
          `${confidenceBadge}\n${confidenceReason}` +
          (inconclusive ? `\nUnmet criteria: ${critOutcome.unmetLabels.join("; ")}` : "") +
          (critOutcome.deferredLabels.length > 0
            ? `\nDeferred to implementation: ${critOutcome.deferredLabels.join("; ")}`
            : "") +
          (hasEmptySections ? `\nUnresolved areas: ${refinementTopics.join(", ")}` : "") +
          // Same invariant as `recommendLine` above — this must name the same
          // option as `defaultIndex`/`recommendReason`, not `recommendation`
          // directly (which can differ from the resolved default on the
          // explicit-fallback path in resolvePostDebateDefaultIndex).
          `\n→ ${recommendReason}`,
        isRequired: false,
        options: baseOptions,
        defaultIndex,
      },
    } as StreamChunk;
    answer = await respondToQuestion(questionId);
    if (answer === COUNCIL_ANSWER_DISMISSED) {
      // Esc — the user closed the card. Take NO action (the pre-existing
      // fall-through to persistence). Distinguishing this from an empty
      // SUBMIT is why the sentinel exists.
      answer = "";
      idealTrace("council.postDebate.dismissed", { sessionId });
    } else if (answer.trim().length === 0) {
      // An EMPTY submit on a card that has a pre-selected recommendation means
      // "take the default", not "do nothing". The UI reports a freetext option
      // submitted with no typed text as `""` (session 811336618ee0 logged
      // answerKind:"freetext", answerText:"" against selectedOptionLabel
      // "Keep working the 2 unmet criteria"), and `""` matched no branch below,
      // so the council persisted and exited — silently discarding the only
      // instruction the user gave it. Resolve `""` to the default option's value.
      const fallback = baseOptions[defaultIndex]?.value ?? "";
      if (fallback) {
        idealTrace("council.postDebate.emptyAnswerDefaulted", { sessionId, defaultIndex, fallback });
        answer = fallback;
      }
    }
  }
  // F3 I5 — a degraded run's plan can never be admitted, so "implement"
  // (a paid planner draft) is refused even when typed by hand.
  // Not in sprintPlanningMode: there "implement" is only an auto-lock token (see above).
  if (degradedRerunPinned && answer === "implement" && !options?.sprintPlanningMode) {
    yield {
      type: "content",
      content: `\n> ${formatDegradedLine(degraded)} — implement is unavailable for a degraded council (its plan cannot be admitted). Saving instead; rerun /council once the leader is healthy.\n`,
    };
    answer = "save_exit";
  }
  const transition = resolvePhaseOutcomeTransition(
    outcomeEnvelope,
    answer === "ask_followup" ||
      answer === "implement" ||
      answer === "save_exit" ||
      answer === "continue_session" ||
      answer === "retry_synthesis" ||
      answer === "refine"
      ? answer
      : undefined,
  );
  if (transition !== "continue") {
    const fallbackAction =
      outcomeEnvelope.trustLevel === "invalidated"
        ? state.synthesisFailReason
          ? "retry_synthesis"
          : "save_exit"
        : "ask_followup";
    if (answer !== fallbackAction) {
      yield {
        type: "content",
        content:
          `\n> Council transition gate blocked \`${answer || "(empty)"}\` ` +
          `because trust is ${outcomeEnvelope.trustLevel}. Routing to \`${fallbackAction}\` instead.\n`,
      };
      answer = fallbackAction;
    }
  }
  idealTrace("council.postDebate.answer", { sessionId, answer });
  // C1 — `postDebateAction` / `onPostDebateAction` are NOT set here. The
  // relay fires once, AFTER the branch tree below, with the action the run
  // actually ended on (see `resolvedPostDebateAction`). Firing it at the
  // pick meant "implement" reached tool-engine.ts:852 while the plan block
  // 200 lines below was still running, and the caller then ran an ungated
  // prose implementation turn on top of the gated per-phase loop.
  // Echo the human-readable option label, never the raw action id
  // (`continue_session`, `save_exit`, …) — the id is an internal routing
  // token users should never see. Free-text follow-ups (no matching option)
  // echo verbatim.
  const answeredLabel = baseOptions.find((o) => o.value === answer)?.label ?? answer;
  // No "↳ choice" echo in sprint-planning mode — there was no user choice to
  // echo (the plan was auto-locked above with its own status line).
  // U1 — nor when the interactive askcard UI already rendered a paired
  // question+answer transcript record for this questionId (see
  // `QuestionResponder.wasAnsweredByCard`); headless never sets that flag,
  // so its echo — the only record it has — is unaffected.
  if (!options?.sprintPlanningMode && !respondToQuestion.wasAnsweredByCard?.(questionId)) {
    yield { type: "content", content: `\n  ↳ ${answeredLabel}\n` };
  }

  // Treat any non-empty answer that doesn't match a known choice value as a follow-up question.
  const knownValues = new Set([
    "save_exit",
    "continue_session",
    "refine",
    "ask_followup",
    "implement",
    "retry_synthesis",
    "",
  ]);
  const isFollowupText =
    answer === "ask_followup" || (typeof answer === "string" && answer.trim().length > 0 && !knownValues.has(answer));

  // `ask_followup` is the VALUE of the pinned "Keep working the N unmet
  // criteria" / "Raise confidence" / dissent options. It arrives when the
  // user picks one of those without typing a question of their own. It used
  // to reach no branch at all — `isFollowupText` was true but the follow-up
  // branch below is guarded `&& answer !== "ask_followup"` — so the run fell
  // straight through to the save_exit tail. Build the follow-up topic from
  // what the card itself said was open, so picking the recommended option
  // does what its label promises.
  const followupTopic =
    answer === "ask_followup"
      ? critOutcome.unmetLabels.length > 0
        ? `Close the unmet success criteria: ${critOutcome.unmetLabels.join("; ")}. For each, state what would satisfy it, cite the concrete evidence, and say plainly if it cannot be settled by discussion alone.`
        : dissent
          ? `Re-argue ${dissent.role}'s standing objection to "${dissent.criterion}"${dissent.split ? `: ${dissent.split}` : ""}. Either resolve it against the evidence or record it as an accepted trade-off.`
          : "Raise confidence in this outcome: name the load-bearing claims, back each against the codebase or sources, and mark any that could not be grounded."
      : "";
  return { answer, isFollowupText, followupTopic };
}
