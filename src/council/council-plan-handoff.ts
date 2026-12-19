/**
 * The implement handoff (step R10c, "implement").
 *
 * ONE job: turn an approved conclusion into a reviewed plan — the leader drafts
 * PLAN.md, the panel that argued the topic reviews it, the post-plan card asks
 * execute / revise / save — and return the terminal action the pick resolved to
 * (`execute_plan` arms Phase E; everything else is `save_exit`). Snapshots the FLOW
 * state before the review writes it, so the finish step can restore it.
 */
import { existsSync, readFileSync } from "node:fs";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { isFlowHardGateEnabled } from "../workflow/flags.js";
import { planningArtifact } from "../workflow/paths.js";
import { canExecute, readState } from "../workflow/workflow-engine.js";
import { buildPostPlanCard } from "./council-post-debate.js";
import type { CouncilPostDebateContext } from "./council-run-state.js";
import { resolveDebateSummary } from "./debate-summary.js";
import { buildCouncilCandidatePool } from "./leader.js";
import { type PlanPhase, parsePlanMarkdown } from "./plan-artifact.js";
import {
  describePlannerFailure,
  plannerFailureSignature,
  reviewOutcomeSignature,
  runPlannerPhase,
  runPlanReview,
} from "./plan-phase.js";
import { COUNCIL_ANSWER_DISMISSED } from "./types.js";

/** Returns the terminal action: `execute_plan` (Phase E runs the plan) or `save_exit`. */
export async function* runPlanHandoff(
  ctx: CouncilPostDebateContext,
): AsyncGenerator<StreamChunk, string | null, unknown> {
  const { env, state, topic, leaderModelId, panelPool, pinnedMembers, debateState, randomUUID } = ctx;
  const { sessionId, respondToQuestion, options, llm, degraded } = env;
  let resolvedPostDebateAction: string | null = null;
  // D3/Task 8 — the reviewed-plan handoff. Previously "implement" fell
  // through to normal persistence and postDebateContinuation fed the RAW
  // synthesis prose back through processMessage on the next turn; PIL
  // classified that prose taskType=analyze/deliverable=report
  // (interaction_logs id 2498, session 3a8378db4adf) and the turn ran as a
  // report against planVerified:false. Fix: draft a phased PLAN.md
  // (runPlannerPhase), have the panel that just argued the topic review it
  // (runPlanReview — also writes PLAN-VERIFY.md, satisfying the FLOW
  // mutation gate at heavy depth), then hand the user buildPostPlanCard's
  // own execute_plan/revise_plan/save_exit choice. Only execute_plan sets
  // executePlanPath, which Phase E below turns into the gated per-phase
  // runPlanExecution loop.
  const planCwd = options?.cwd ?? process.cwd();
  // C1 — every exit from this block that is NOT "execute_plan" (planner
  // failed, user saved, user pressed Esc, revision budget exhausted) is a
  // save-and-stop. Default to that and let the execute_plan pick below
  // override it, so no exit path can leave the caller holding the
  // non-terminal "implement".
  resolvedPostDebateAction = "save_exit";
  // I5 — snapshot BEFORE runPlannerPhase/runPlanReview mutate STATE.md
  // and PLAN-VERIFY.md.
  try {
    const s = readState(planCwd);
    const planVerifyPath = planningArtifact(planCwd, "PLAN-VERIFY.md");
    state.flowStateBefore = {
      phase: s.phase,
      planVerified: s.planVerified,
      planVerifyPath,
      planVerifyDoc: existsSync(planVerifyPath) ? readFileSync(planVerifyPath, "utf8") : null,
    };
  } catch (err) {
    console.error(`[council] could not snapshot FLOW state before the plan phase: ${(err as Error)?.message}`);
  }
  const exchangesText = resolveDebateSummary(debateState);
  let draftSynthesis = state.synthesisText;
  const MAX_MANUAL_PLAN_REVISIONS = 3;
  // D-3 — the manual revision loop's own convergence tracking, distinct
  // from runPlanReview's INTERNAL bounded retry (getPlanReviewDebateRetries):
  // that one re-enters the planner automatically on a `revise` verdict,
  // bounded by its own retry budget, before ever returning here. This one
  // is entered ONLY when the user explicitly picks "Revise the plan" on
  // the card below. `prevRoundSignature` is this OUTER loop's last-seen
  // outcome; `prevRevisionHadNewInput` is whether the pick that led to the
  // CURRENT round carried freetext (vs. the bare option with nothing
  // typed). When a round reproduces the prior round's signature AND the
  // revise that led to it had no new input, another blind revise is
  // predictable, not useful — see PostPlanCardInput.revisionConverged.
  let prevRoundSignature: string | null = null;
  let prevRevisionHadNewInput = false;
  // F6 — the planner (the leader) writes PLAN.md, so the panel review must not seat its
  // critic on that model. A pool failure keeps the reviewers as debated, but never silently.
  const buildReviewCriticSeparation = async () => {
    try {
      return {
        pool: panelPool ?? (await buildCouncilCandidatePool(debateState.active)),
        pinned: pinnedMembers,
        isBlocked: (id: string) => llm.isModelBlocked?.(id) === true,
        onResult: (result: import("./critic-author.js").CriticAuthorResult) => {
          if (result.criticIsAuthor) state.criticIsAuthor = true;
        },
      };
    } catch (err) {
      logger.error("orchestrator", "[council] critic/author separation for the plan review failed", {
        error: describeError(err).message,
      });
      return undefined;
    }
  };
  for (let manualRevision = 0; ; manualRevision += 1) {
    yield { type: "content", content: "\n> Drafting an implementation plan from the approved conclusion...\n" };
    const plannerGen = runPlannerPhase({
      cwd: planCwd,
      topic,
      synthesis: draftSynthesis,
      exchanges: exchangesText,
      plannerModelId: leaderModelId,
      llm,
      sessionId,
    });
    // biome-ignore lint/suspicious/noImplicitAnyLet: shape inferred from runPlannerPhase generator
    let plannerStep;
    do {
      plannerStep = await plannerGen.next();
      if (!plannerStep.done && plannerStep.value) yield plannerStep.value;
    } while (!plannerStep.done);
    const plannerOutcome = plannerStep.value;
    if (!plannerOutcome.ok) {
      // D-2 — name WHICH of the three causes happened instead of the bare
      // "could not produce a gateable plan" category (session 947db934b573
      // ran this exact path three times with no way to tell them apart).
      const causeMessage = describePlannerFailure(plannerOutcome);
      const stagnant =
        prevRoundSignature !== null &&
        !prevRevisionHadNewInput &&
        plannerFailureSignature(plannerOutcome) === prevRoundSignature;
      yield {
        type: "content",
        content: stagnant
          ? `\n> ${causeMessage} This is the identical failure the last blind revision produced — another one would not help. Saving the conclusion without executing.\n`
          : `\n> ${causeMessage} Saving the conclusion without executing.\n`,
      };
      break;
    }

    const reviewGen = runPlanReview({
      cwd: planCwd,
      topic,
      synthesis: draftSynthesis,
      exchanges: exchangesText,
      plannerModelId: leaderModelId,
      leaderModelId,
      participants: debateState.active,
      llm,
      sessionId,
      degraded,
      criticSeparation: await buildReviewCriticSeparation(),
    });
    // biome-ignore lint/suspicious/noImplicitAnyLet: shape inferred from runPlanReview generator
    let reviewStep;
    do {
      reviewStep = await reviewGen.next();
      if (!reviewStep.done && reviewStep.value) yield reviewStep.value;
    } while (!reviewStep.done);
    const reviewOutcome = reviewStep.value;
    const thisRoundSignature = reviewOutcomeSignature(reviewOutcome);
    // D-3 — see the loop-level comment above: converged only when this
    // round's outcome is the SAME as last round's AND the revise that led
    // here added nothing new to act on.
    const revisionConverged =
      reviewOutcome.verdict !== "approve" &&
      prevRoundSignature !== null &&
      !prevRevisionHadNewInput &&
      thisRoundSignature === prevRoundSignature;

    // Re-read PLAN.md rather than trusting plannerOutcome.phases: runPlanReview
    // may have redrafted it internally (revise loop) before returning.
    let reviewedPhases: PlanPhase[];
    try {
      reviewedPhases = parsePlanMarkdown(readFileSync(plannerOutcome.planPath, "utf8"));
    } catch (err) {
      console.error(`[council] could not re-read ${plannerOutcome.planPath} after review: ${(err as Error).message}`);
      reviewedPhases = plannerOutcome.phases;
    }

    // I9 — ask the REAL gate, not a re-derived rule: `canExecute` is what
    // the tool-engine write-mutex wrapper consults before every mutation
    // tool, and `evaluateMutationGate` only arms it at explicit heavy
    // depth (quick/standard/null fail open). If it would block, the phase
    // turns would run, write nothing, fail verify and halt at P0 — so the
    // card withdraws execute rather than selling a paid no-op.
    let gateBlocksExecution = false;
    try {
      const flowDepth = readState(planCwd).depth;
      gateBlocksExecution = isFlowHardGateEnabled() && flowDepth === "heavy" && !canExecute(planCwd, flowDepth).allowed;
    } catch (err) {
      // Fail OPEN, exactly like evaluateMutationGate does on a corrupt
      // .planning — a state-read fault must not remove the user's only
      // path forward. Logged so it is never a silent behaviour change.
      console.error(`[council] post-plan gate probe failed (offering execute anyway): ${(err as Error)?.message}`);
    }
    const card = buildPostPlanCard({
      planPath: plannerOutcome.planPath,
      phases: reviewedPhases,
      verdict: reviewOutcome.verdict,
      concerns: reviewOutcome.concerns,
      gateBlocksExecution,
      revisionConverged,
      degraded: reviewOutcome.degraded,
    });
    const planQuestionId = randomUUID();
    yield {
      type: "council_question",
      content: `## ${card.question}`,
      councilQuestion: {
        questionId: planQuestionId,
        phase: "post-plan",
        question: card.question,
        context: card.context,
        isRequired: false,
        options: card.options,
        defaultIndex: card.defaultIndex,
      },
    } as StreamChunk;
    let planAnswer = await respondToQuestion(planQuestionId);
    if (planAnswer === COUNCIL_ANSWER_DISMISSED) {
      // Esc — the user closed the card. Take NO action, mirroring the
      // post-debate card's dismiss handling (:1640-1645) — an approved
      // plan's own defaultIndex is `execute_plan`, so collapsing dismiss
      // into "take the default" here would let closing the card with Esc
      // silently start N agent turns that edit code and shell out. "save_exit"
      // is the equivalent no-op: keep the plan on disk, execute nothing.
      planAnswer = "save_exit";
    } else if (planAnswer.trim().length === 0) {
      // An EMPTY submit means "take the recommended default" — same
      // rationale as the post-debate card (:1646-1658). Distinct from
      // dismiss above precisely so Esc can never resolve to execute_plan.
      planAnswer = card.options[card.defaultIndex]?.value ?? "save_exit";
    }
    const planAnswerLabel = card.options.find((o) => o.value === planAnswer)?.label ?? planAnswer;
    // U1 — skip when the askcard UI already rendered this plan-confirm
    // question+answer as one transcript record (headless is unaffected —
    // see `QuestionResponder.wasAnsweredByCard`).
    if (!respondToQuestion.wasAnsweredByCard?.(planQuestionId)) {
      yield { type: "content", content: `\n  ↳ ${planAnswerLabel}\n` };
    }

    if (planAnswer === "execute_plan") {
      state.executePlanPath = plannerOutcome.planPath;
      resolvedPostDebateAction = "execute_plan";
      break;
    }
    if (planAnswer === "save_exit") {
      break;
    }
    // F3 N1 — a typed revision cannot rescue a degraded run's plan (the
    // same run's review refuses it again); never pay for that redraft.
    if (reviewOutcome.degraded) {
      yield {
        type: "content",
        content: `\n> Council degraded — rerun required; not redrafting. Plan saved at ${plannerOutcome.planPath} without executing.\n`,
      };
      break;
    }

    // Anything else is a revise: either the bare "revise_plan" value (the
    // option picked with nothing typed) or free-text comments. Bounded —
    // user-driven, never automatic, but an unbounded loop would still let
    // repeated picks burn cost forever.
    if (manualRevision + 1 >= MAX_MANUAL_PLAN_REVISIONS) {
      console.error(
        `[council] manual plan revision budget (${MAX_MANUAL_PLAN_REVISIONS}) exhausted — saving without executing`,
      );
      yield {
        type: "content",
        content: `\n> Revision budget exhausted — plan saved at ${plannerOutcome.planPath} without executing.\n`,
      };
      break;
    }
    const comments =
      planAnswer === "revise_plan" ? reviewOutcome.concerns.join("; ") || "Please revise the plan." : planAnswer;
    draftSynthesis = [draftSynthesis, "", "User-requested revision:", comments].join("\n");
    // D-3 — record what THIS round produced and whether the pick that
    // continues the loop carried new input, so the NEXT iteration can
    // detect a repeat. `revisionConverged` above already withdrew
    // "revise_plan" whenever this was true, so `planAnswer` reaching here
    // as the literal "revise_plan" can only mean the bare pick (no
    // freetext) — never a converged round the user tried to push through.
    prevRoundSignature = thisRoundSignature;
    prevRevisionHadNewInput = planAnswer !== "revise_plan";
  }
  return resolvedPostDebateAction;
}
