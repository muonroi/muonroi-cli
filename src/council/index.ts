import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { judgeCouncilOutcome } from "../ee/judge.js";
import { recordCouncilOutcome } from "../ee/phase-outcome.js";
import { idealTrace } from "../product-loop/ideal-trace.js";
import { appendSystemMessage, logInteraction } from "../storage/index.js";
import { SessionStore } from "../storage/sessions.js";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { isFlowHardGateEnabled } from "../workflow/flags.js";
import { planningArtifact } from "../workflow/paths.js";
import { advancePhase, canExecute, readState, setStateField } from "../workflow/workflow-engine.js";
import { buildPostPlanCard } from "./council-post-debate.js";
import { buildPostDebateCard } from "./council-post-debate-card.js";
import type { RunCouncilOptions } from "./council-run-setup.js";
import type { CouncilPostDebateContext } from "./council-run-state.js";
import { createCouncilRunEnv, createCouncilRunState } from "./council-run-state.js";
import { runBriefStep } from "./council-step-brief.js";
import { runDebateStep } from "./council-step-debate.js";
import { runDebatePlanStep } from "./council-step-debate-plan.js";
import { runLaunchStep } from "./council-step-launch.js";
import { runRosterStep } from "./council-step-roster.js";
import { runSynthesisStep } from "./council-step-synthesis.js";
import { resolveDebateSummary } from "./debate-summary.js";
import { detectOutOfStackProposals, writeDecisionsLock } from "./decisions-lock.js";
import {
  capConfidenceForDegraded,
  degradedPhases,
  formatDegradedLine,
  hasDegradingStep,
  recoveredPhases,
} from "./degraded.js";
import { buildCouncilCandidatePool } from "./leader.js";
import { type PlanPhase, parsePlanMarkdown } from "./plan-artifact.js";
import { runPlanExecution } from "./plan-execution.js";
import {
  describePlannerFailure,
  plannerFailureSignature,
  reviewOutcomeSignature,
  runPlannerPhase,
  runPlanReview,
} from "./plan-phase.js";
import { runPlanning } from "./planner.js";
import type { ActionPlan, CouncilLLM, EnhancedCouncilOutcome, PreflightResponder, QuestionResponder } from "./types.js";
import { COUNCIL_ANSWER_DISMISSED, resolvePhaseOutcomeTransition } from "./types.js";

export type { PostDebateAction, PostPlanCard, PostPlanCardInput } from "./council-post-debate.js";
export {
  buildNeutralPostCouncilContinuation,
  buildPostPlanCard,
  extractReadableSynthesis,
  pickPostDebateRecommendation,
  postDebateContinuation,
  resolvePostDebateDefaultIndex,
  resolveRunKind,
  summarizeCriteriaOutcome,
  synthesisIsImplementation,
} from "./council-post-debate.js";
export type { RunCouncilOptions } from "./council-run-setup.js";
export {
  collectSpecEdit,
  MAX_LAUNCH_CARD_EDIT_ROUNDS,
  resolveCappedChoice,
  withCouncilSignal,
} from "./council-run-setup.js";

export async function* runCouncil(
  topic: string,
  sessionModelId: string,
  messages: ReadonlyArray<{ role: string; content: string | unknown }>,
  sessionId: string | undefined,
  rawLlm: CouncilLLM,
  respondToQuestion: QuestionResponder,
  respondToPreflight: PreflightResponder,
  processMessageFn: (message: string) => AsyncGenerator<StreamChunk, void, unknown>,
  options?: RunCouncilOptions,
): AsyncGenerator<StreamChunk, string | null, unknown> {
  const env = createCouncilRunEnv({
    sessionModelId,
    messages,
    sessionId,
    rawLlm,
    respondToQuestion,
    respondToPreflight,
    processMessageFn,
    options,
  });
  const { stats, budgetGuard, councilCostNow, councilCostLine, llm, userAborted, terminalDone, degraded } = env;
  // Values more than one council step writes (council-run-state.ts).
  const state = createCouncilRunState();

  const panel = yield* runRosterStep(env, state, topic);
  if (panel.halted) return null;
  const { leaderResolution, leaderModelId, pinnedMembers, panelPool } = panel;

  const brief = yield* runBriefStep(env, panel, topic);
  if (brief.halted) return null;
  const { active, spec, pilCtx } = brief;

  const debatePlanStep = yield* runDebatePlanStep(env, state, panel, brief);
  if (debatePlanStep.halted) return null;
  const { debatePlan } = debatePlanStep;

  const launch = yield* runLaunchStep(env, panel, brief, debatePlanStep, topic);
  if (launch.halted) return null;
  // The launch card's edit round may have corrected the topic (Trap 1): write it back.
  topic = launch.topic;

  const debateStep = yield* runDebateStep(env, panel, brief, debatePlanStep, launch, topic);
  if (debateStep.halted) return null;
  const { debateState } = debateStep;

  const synthesis = yield* runSynthesisStep(env, state, panel, brief, debatePlanStep, launch, debateState, topic);
  if (synthesis.halted) return null;
  const { outcomeEnvelope } = synthesis;
  /**
   * C1 — the TERMINAL action the post-debate block resolved to, when that
   * differs from the value the user picked on the card. `implement` is not a
   * terminal action: it only REQUESTS a plan. The plan block below resolves it
   * to `execute_plan` (the gated per-phase loop ran) or `save_exit` (the plan
   * was saved and nothing ran) — and it is that resolution, never the raw
   * `implement`, that gets relayed to the caller. Relaying `implement` is what
   * made tool-engine.ts build `postDebateContinuation("implement", …)` and run
   * a SECOND, ungated implementation turn on the raw synthesis after the phase
   * loop had already finished (and after a halt, and after save_exit, and
   * after Esc). null = the pick was already terminal; relay it verbatim.
   */
  let resolvedPostDebateAction: string | null = null;

  // ── Post-Debate AskCard: What next? ─────────────────────────────────────────
  // `suppressPostDebate` skips this ENTIRE interactive block (recommendation,
  // option set, card, respondToQuestion, the planner/plan-review/post-plan-card
  // path, postDebateAction, onPostDebateAction, and the whole routing tree). On
  // that path the agent that called `convene_council` / `runDebate` decides what
  // happens next — the CLI must not hardcode a post-council pick. The
  // persistence block below still runs (audit trail, not a decision), and the
  // function returns synthesisText as usual.
  //
  // NOTE this block holds the ONLY two consumers of the launch card's intent
  // lock: `resolveRunKind(spec.intentKind, …)` below, and the `implement` branch
  // that runs the planner + review + post-plan card. Suppressing it therefore
  // makes the intent gate cosmetic — which is exactly what `/council` did while
  // it passed the old combined `convenePath` flag (C2, 2026-08-06).
  if (sessionId && !options?.suppressPostDebate) {
    try {
      const { randomUUID } = await import("crypto");
      const postDebate: CouncilPostDebateContext = {
        env,
        state,
        topic,
        leaderModelId,
        panelPool,
        pinnedMembers,
        spec,
        pilCtx,
        debatePlan,
        debateState,
        outcomeEnvelope,
        randomUUID,
      };
      const card = buildPostDebateCard(postDebate);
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
        answer === "ask_followup" ||
        (typeof answer === "string" && answer.trim().length > 0 && !knownValues.has(answer));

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

      if (answer === "retry_synthesis") {
        yield { type: "content", content: "\n> Retrying synthesis with compact prompt (final positions only)…\n" };
        const refineGen = runPlanning(
          debateState,
          spec,
          debateState.active,
          leaderModelId,
          respondToPreflight,
          llm,
          debatePlan,
          pilCtx?.outputStyle ?? undefined,
        );
        // biome-ignore lint/suspicious/noImplicitAnyLet: shape inferred from runPlanning generator
        let refineResult;
        do {
          refineResult = await refineGen.next();
          if (!refineResult.done && refineResult.value) yield refineResult.value;
        } while (!refineResult.done);
        state.outcome = refineResult.value.outcome;
        state.plan = refineResult.value.plan;
        state.synthesisText = refineResult.value.synthesisText;
        state.synthesisFailReason = refineResult.value.synthesisFailReason;
      } else if (isFollowupText) {
        // Re-synthesize with the follow-up framed as user input. `answer` carries
        // the user's own text when they typed one; when they picked the pinned
        // option instead (`answer === "ask_followup"`) we use the topic derived
        // above from the still-open criteria / recorded dissent.
        const followupQuestion = answer === "ask_followup" ? followupTopic : answer;
        yield { type: "content", content: `\n> Council answering follow-up using prior debate context...\n` };
        const followupCtx = `### Follow-up question from user\n${followupQuestion}\n\n_Use the debate exchanges above and cite the role(s) whose position you draw from._`;
        const refineGen = runPlanning(
          debateState,
          spec,
          debateState.active,
          leaderModelId,
          respondToPreflight,
          llm,
          debatePlan,
          pilCtx?.outputStyle ?? undefined,
          followupCtx,
        );
        // biome-ignore lint/suspicious/noImplicitAnyLet: shape inferred from runPlanning generator
        let refineResult;
        do {
          refineResult = await refineGen.next();
          if (!refineResult.done && refineResult.value) yield refineResult.value;
        } while (!refineResult.done);
        state.outcome = refineResult.value.outcome;
        state.plan = refineResult.value.plan;
        state.synthesisText = refineResult.value.synthesisText;
        state.synthesisFailReason = refineResult.value.synthesisFailReason;
      } else if (options?.sprintPlanningMode) {
        // A1 FIX: "Lock plan and execute Sprint 1" — stay within sprint-runner.
        //
        // Gated on sprintPlanningMode itself, not on a specific `answer` value —
        // this branch used to key on the now-removed `generate_plan` action id
        // (a separate, always-identical alias to `implement`; dead code removed
        // 2026-08-04, see docs/superpowers/specs/2026-08-04-council-intent-plan-gate-design.md).
        // sprintPlanningMode is the ONLY caller of this branch (its answer is
        // always auto-set above, never user-chosen), so keying on the mode
        // itself is both simpler and immune to the action-id vocabulary churn.
        //
        // Previously this branch called runExecution(plan, processMessageFn) which
        // bypassed sprint-runner's verification/judgment/done-gate stages entirely.
        // The correct behavior: synthesize the plan (if not already done), then
        // return synthesisText to the sprint-runner caller so it can proceed with
        // Step 4 (implementation), Step 5 (verification), Step 6 (judgment), etc.
        //
        // P7 optimization: skip re-synthesis when action items already exist.
        const existingActionItems = pickActionItemsFromOutcome(state.outcome);
        if (existingActionItems.length >= 3) {
          // S3a: carry the raw action-item objects out to sprint-runner.ts via the
          // by-reference stats object BEFORE synthesizePlanFromActionItems flattens
          // them below — see CouncilStats.structuredActionItems.
          stats.structuredActionItems = existingActionItems;
          const synthesizedPlan = synthesizePlanFromActionItems(existingActionItems);
          state.plan = synthesizedPlan;
          // Mirror plan onto the outcome so downstream persistence sees it.
          if (state.outcome) {
            state.outcome.plan = synthesizedPlan;
          }
          yield {
            type: "content",
            content:
              `\n> Plan locked: ${existingActionItems.length} action items committed — ` +
              `sprint runner will execute planning → implementation → verification → judgment.\n`,
          };
          // Serialize the plan steps into synthesisText so sprint-runner's
          // processMessageFn receives a human-readable implementation prompt.
          state.synthesisText =
            `Sprint plan locked (${existingActionItems.length} steps):\n` +
            synthesizedPlan.steps.map((s) => `- [${s.priority}] ${s.description}`).join("\n");
          idealTrace("council.generatePlan.locked.fast", {
            sessionId,
            actionItems: existingActionItems.length,
          });
        } else {
          yield { type: "content", content: "\n> Synthesizing sprint plan...\n" };
          const refineGen = runPlanning(
            debateState,
            spec,
            debateState.active,
            leaderModelId,
            respondToPreflight,
            llm,
            debatePlan,
            pilCtx?.outputStyle ?? undefined,
            undefined,
            true,
          );
          // biome-ignore lint/suspicious/noImplicitAnyLet: shape inferred from runPlanning generator
          let refineResult;
          do {
            refineResult = await refineGen.next();
            if (!refineResult.done && refineResult.value) yield refineResult.value;
          } while (!refineResult.done);
          state.outcome = refineResult.value.outcome;
          state.plan = refineResult.value.plan;
          state.synthesisText = refineResult.value.synthesisText;
          state.synthesisFailReason = refineResult.value.synthesisFailReason;
          yield {
            type: "content",
            content:
              "\n> Plan locked — sprint runner will execute planning → implementation → verification → judgment.\n",
          };
          idealTrace("council.generatePlan.locked.synth", {
            sessionId,
            synthesisLen: state.synthesisText?.length ?? 0,
          });
        }
        // sprintPlanningMode does not execute here — it returns synthesisText to
        // the sprint-runner caller, which drives the full sprint lifecycle
        // (Step 4-8 in sprint-runner.ts). Phase E below gates the new per-phase
        // runPlanExecution loop on `executePlanPath`, which is never set on this
        // branch, so it correctly does not fire either — no suppression needed.
      } else if (answer === "refine" && hasEmptySections) {
        yield { type: "content", content: "\n> Let's clarify the unresolved aspects...\n" };
        const refinedAnswers: Array<{ section: string; answer: string }> = [];
        for (const label of refinementTopics) {
          const sqId = randomUUID();
          yield {
            type: "council_question",
            content: `## Refine: ${label}`,
            councilQuestion: {
              questionId: sqId,
              phase: "post-debate",
              question: `What should go in the "${label}" section?`,
              context: `The debate did not produce a clear ${label}. Provide your input to be included in the final outcome.`,
              isRequired: false,
              options: [
                {
                  label: "Skip — leave as-is",
                  description: "Keep the current (empty) value",
                  value: "",
                  kind: "choice",
                },
                { label: "Type something", description: "Write your own input", value: "", kind: "freetext" },
              ],
            },
          } as StreamChunk;
          const ans = await respondToQuestion(sqId);
          // U1 — read (consume) this once regardless of the skip/blank branch
          // below, so the flag can never linger in CouncilManager's set.
          const answeredByCard = respondToQuestion.wasAnsweredByCard?.(sqId) ?? false;
          refinedAnswers.push({ section: label, answer: ans });
          // Only echo sections the user actually filled. "Skip — leave as-is"
          // returns an empty value; echoing it emits a blank "↳ " bubble per
          // section (6 skips = 6 empty rows of transcript garbage). Prefix the
          // section label so a real answer reads as "↳ <section>: <answer>".
          // Also skip when the askcard UI already rendered this section's
          // question+answer as one transcript record (headless is unaffected —
          // see `QuestionResponder.wasAnsweredByCard`).
          if (ans.trim().length > 0 && !answeredByCard) {
            yield { type: "content", content: `\n  ↳ ${label}: ${ans}\n` };
          }
        }
        // Build refineContext string from user answers
        const refineCtx = refinedAnswers
          .filter((ra) => ra.answer && ra.answer.trim().length > 0)
          .map((ra) => `### ${ra.section}\nThe user provided: ${ra.answer}`)
          .join("\n\n");
        // Re-run synthesis WITH user's input injected into prompt
        yield { type: "content", content: "\n> Re-synthesizing with your input...\n" };
        const refineGen = runPlanning(
          debateState,
          spec,
          debateState.active,
          leaderModelId,
          respondToPreflight,
          llm,
          debatePlan,
          pilCtx?.outputStyle ?? undefined,
          refineCtx,
        );
        // biome-ignore lint/suspicious/noImplicitAnyLet: shape inferred from runPlanning generator
        let refineResult;
        do {
          refineResult = await refineGen.next();
          if (!refineResult.done && refineResult.value) yield refineResult.value;
        } while (!refineResult.done);
        state.outcome = refineResult.value.outcome;
        state.plan = refineResult.value.plan;
        state.synthesisText = refineResult.value.synthesisText;
        state.synthesisFailReason = refineResult.value.synthesisFailReason;
      } else if (answer === "implement") {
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
            console.error(
              `[council] could not re-read ${plannerOutcome.planPath} after review: ${(err as Error).message}`,
            );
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
            gateBlocksExecution =
              isFlowHardGateEnabled() && flowDepth === "heavy" && !canExecute(planCwd, flowDepth).allowed;
          } catch (err) {
            // Fail OPEN, exactly like evaluateMutationGate does on a corrupt
            // .planning — a state-read fault must not remove the user's only
            // path forward. Logged so it is never a silent behaviour change.
            console.error(
              `[council] post-plan gate probe failed (offering execute anyway): ${(err as Error)?.message}`,
            );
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
      }
      // "save_exit" falls through to normal persistence — "implement" is now
      // handled above (D3/Task 8 plan draft → review → post-plan card).

      // ── C1: the single, terminal post-debate relay ────────────────────────
      // Fires exactly once, here, AFTER every branch has run — so what the
      // caller sees is what the run actually ended on. `resolvedPostDebateAction`
      // is set only by the plan block (implement → execute_plan | save_exit);
      // every other pick is already terminal and relays verbatim.
      //
      // Measured defect this closes: index.ts fired this callback at the pick,
      // before the plan block, and never re-fired. tool-engine.ts:852 read
      // "implement" and ran postDebateContinuation's ~14K-char prose through
      // processMessage — an ungated second implementation turn that fired even
      // when the phase loop had HALTED on a failed verify.
      const effectiveAction = resolvedPostDebateAction ?? answer;
      state.postDebateAction = effectiveAction;
      idealTrace("council.postDebate.effectiveAction", { sessionId, picked: answer, effectiveAction });
      options?.onPostDebateAction?.(effectiveAction);
    } catch (err) {
      // Post-debate interaction (menu, follow-up re-synthesis, refine) is
      // non-critical to the persisted outcome, so we swallow — but NEVER
      // silently: a throw here previously vanished, hiding a "sprint plan lock
      // stalled" root cause (originally traced under the now-removed
      // `generate_plan` action id). Log it and breadcrumb it so blocker-5
      // forensics can see whether the tail was reached via an exception.
      console.error(`[council] post-debate interaction failed: ${(err as Error)?.message}`);
      idealTrace("council.postDebate.threw", { sessionId, err: (err as Error)?.message });
    }
  }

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
    return null;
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

  // I8 — the session is marked completed AFTER Phase E, not before it. This
  // block used to sit here, above the execution loop: `postDebateAction` is
  // "execute_plan"/"implement", never "continue_session", so the session was
  // flagged completed and every message the N phase turns then wrote landed on
  // a session already marked done — it dropped out of the resume picker
  // mid-run. See `markSessionCompleted` below, called once execution is over.
  const markSessionCompleted = () => {
    // EXCEPT on "continue_session", where the agent keeps working in this
    // session; marking it completed is what dropped it from the resume picker.
    if (!sessionId || state.postDebateAction === "continue_session") return;
    try {
      new SessionStore(options?.cwd ?? process.cwd()).setStatus(sessionId, "completed");
    } catch (err) {
      // Non-critical (the run is over either way) but never silent: a storage
      // fault here is what makes a finished session look abandoned.
      console.error(`[council] could not mark session ${sessionId} completed: ${(err as Error)?.message}`);
    }
  };

  // CQ-16: Judge synthesis quality; confidence < 0.5 → [NEEDS HUMAN REVIEW] flag
  // CQ-17: Record council outcome to EE brain (fire-and-forget)
  void judgeCouncilOutcome(state.synthesisText)
    .then((verdict) => {
      if (userAborted()) return;
      // CQ-16: Append review flag if confidence < 0.5
      if (verdict.confidence < 0.5 && sessionId) {
        try {
          appendSystemMessage(
            sessionId,
            `[NEEDS HUMAN REVIEW] Council synthesis confidence: ${(verdict.confidence * 100).toFixed(0)}%. Reason: ${verdict.reason}`,
          );
        } catch {
          /* non-critical */
        }
      }
      // CQ-17: Record to EE brain
      recordCouncilOutcome(topic, state.synthesisText, verdict, {
        sessionId,
        durationMs: Date.now() - stats.startMs,
      });
    })
    .catch(() => {
      /* non-critical */
    });

  // ── Phase E: Execute (gated per-phase — set only by "execute_plan" on the
  // post-plan card above; never auto-fires, and never under suppressPostDebate since
  // that path skips the interactive block entirely by design) ────────────────
  //
  // I7 — this block is now inside its own try/catch/finally. It sits AFTER the
  // post-debate try/catch closes, and it was near-inert before this branch; it
  // now drives N full agent turns. A throw from `processMessage` inside the
  // `for await` would escape runCouncil entirely, skipping the stats block and
  // the terminal `{type:"done"}` below — and on the slash path also skipping
  // orchestrator.ts's `innerDoneSeen` re-emit, so the TUI consumer's `for await`
  // would never see its break boundary and the turn would hang mounted.
  if (state.executePlanPath) {
    const execStart = Date.now();
    try {
      const execResult = yield* runPlanExecution({
        cwd: options?.cwd ?? process.cwd(),
        planPath: state.executePlanPath,
        processMessage: processMessageFn,
        sessionId,
      });
      idealTrace("council.execution.done", {
        sessionId,
        completed: execResult.completed.length,
        haltedAt: execResult.haltedAt,
      });
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      console.error(`[council] plan execution threw at ${state.executePlanPath}: ${message}`);
      idealTrace("council.execution.threw", { sessionId, err: message });
      yield {
        type: "content",
        content: `\n> Plan execution stopped: ${message}\n> The plan is still on disk at ${state.executePlanPath} — re-run it after fixing the cause.\n`,
      };
    } finally {
      stats.phases.push({ name: "execution", durationMs: Date.now() - execStart });
    }
  }

  // I5 — hand the repo's FLOW workflow state back. `runPlanReview` wrote
  // `PLAN-VERIFY.md verdict: pass`, `Plan Verified: yes` and
  // `Phase: execute` (plan-phase.ts:454-460) into CWD-scoped files that
  // `canExecute` reads on every later turn in this repo. Leaving them set would
  // (a) hold the heavy-depth mutation gate open indefinitely — for a debate that
  // may have only discussed something — and (b) leave an in-flight /ideal run in
  // the same cwd on a Phase this council chose. Restore what was there before
  // the plan block, now that execution (if any) is over: the unlock is scoped to
  // the run that earned it. `PLAN-REVIEW.md` (the actual review content) is
  // deliberately left in place — it is the audit trail, not the gate token.
  if (state.flowStateBefore) {
    const restoreCwd = options?.cwd ?? process.cwd();
    try {
      if (state.flowStateBefore.planVerifyDoc === null) {
        if (existsSync(state.flowStateBefore.planVerifyPath))
          rmSync(state.flowStateBefore.planVerifyPath, { force: true });
      } else {
        writeFileSync(state.flowStateBefore.planVerifyPath, state.flowStateBefore.planVerifyDoc, "utf8");
      }
      setStateField(restoreCwd, "Plan Verified", state.flowStateBefore.planVerified ? "yes" : "no");
      // Only restorable when a phase existed: `advancePhase` cannot express
      // "there was no Phase field". Leaving the council's `execute` in that case
      // is harmless — canExecute checks the PLAN-VERIFY verdict FIRST
      // (workflow-engine.ts:229-237) and that is now back to its prior value.
      if (state.flowStateBefore.phase) advancePhase(restoreCwd, state.flowStateBefore.phase);
      idealTrace("council.flowState.restored", {
        sessionId,
        phase: state.flowStateBefore.phase,
        planVerified: state.flowStateBefore.planVerified,
        hadPlanVerifyDoc: state.flowStateBefore.planVerifyDoc !== null,
      });
    } catch (err) {
      console.error(`[council] could not restore FLOW state in ${restoreCwd}: ${(err as Error)?.message}`);
    }
  }

  // I8 — only now is the run actually over.
  markSessionCompleted();

  // ── Stats ───────────────────────────────────────────────────────────────────
  idealTrace("council.stats", { sessionId });
  const totalMs = Date.now() - stats.startMs;
  // Blocker-5 root cause: in sprintPlanningMode this runCouncil is a SUB-STEP of
  // runSprint, not a standalone turn. The terminal `{type:"done"}` chunk (and the
  // stats banner) are turn-terminal signals — forwarded verbatim by sprint-runner
  // they made the app's stream consumer STOP pulling right here, so the generator
  // suspended at these yields and never returned. sprint-runner's `planGen.next()`
  // therefore never saw `done`, and the Sprint Implementation stage never ran
  // (idle at the composer, no error). A sub-step must not emit them: skip both so
  // the generator returns cleanly and the sprint runner proceeds to implementation.
  if (!options?.sprintPlanningMode) {
    const bannerCostLine = councilCostLine();
    yield {
      type: "content",
      content:
        `\n---\n` +
        `> Council stats: ${stats.calls} API calls, ${(totalMs / 1000).toFixed(1)}s total, ` +
        `${active.length} participants, ${debateState.roundCount} rounds\n` +
        `> Phases: ${stats.phases.map((p) => `${p.name}=${(p.durationMs / 1000).toFixed(1)}s`).join(", ")}\n` +
        (bannerCostLine ? `> ${bannerCostLine}\n` : ""),
    };

    yield { type: "done" };
  }
  idealTrace("council.return", { sessionId, synthesisLen: (state.synthesisText || "").length });
  // The debate and synthesis both genuinely RAN here (unlike the early bails
  // above) — an empty `synthesisText` at this point means the synthesizer
  // itself produced nothing usable, which is a materially different failure
  // from "no reachable provider" or "no panelist opened". Record it only when
  // there is nothing else to return, so a later refinement that DID succeed
  // (synthesisFailReason cleared by that call) never gets overwritten by a
  // stale early failure.
  if (!state.synthesisText.trim() && state.synthesisFailReason) {
    stats.bailReason = { kind: "empty-synthesis", detail: state.synthesisFailReason };
  }
  return state.synthesisText || null;
}

export type { ClarifiedSpec, CouncilLLM, CouncilParticipant, CouncilStats } from "./types.js";

// ── P7: action-item reuse helpers ─────────────────────────────────────────────
//
// Observed in session 1a8fb4be3bc3: when the first synthesis is built under
// an implementation_plan shape, sections.actionItems already contains a full
// objectList of structured steps. Clicking the "Generate Action Plan" post-
// debate option then re-ran the entire synthesizer to produce a near-
// identical second copy — ~128s wasted. These helpers lift existing action
// items into an ActionPlan locally instead of re-running synthesis.

/** Rough cost (seconds) of a re-synthesis call. Used in the UX note. */
const _SYNTH_RERUN_COST_SECONDS = 120;

/**
 * Extract action items from an outcome regardless of which shape produced
 * them. Order of precedence:
 *   1. outcome.sections.actionItems (new per-kind shape, objectList of
 *      structured objects)
 *   2. outcome.actionItems (legacy string array)
 * Returns [] when no usable items found.
 */
function pickActionItemsFromOutcome(outcome: EnhancedCouncilOutcome | null): unknown[] {
  if (!outcome) return [];
  const fromSections = (outcome.sections as Record<string, unknown> | undefined)?.actionItems;
  if (Array.isArray(fromSections) && fromSections.length > 0) return fromSections;
  if (Array.isArray(outcome.actionItems) && outcome.actionItems.length > 0) return outcome.actionItems;
  return [];
}

/**
 * Convert a heterogeneous list of action items (strings OR
 * {step, owner_lens, time_estimate, depends_on, acceptance_criteria}
 * objects) into the ActionPlan.steps shape. Priority is heuristic:
 *   - steps in the last third → "low" (with or without depends_on)
 *   - other steps with no depends_on AND in the first half → "high"
 *   - everything else (depends_on, or the middle band) → "medium"
 * The heuristic isn't perfect but gives the executor a usable ordering;
 * the user can re-rank in the action-plan review preflight.
 */
function synthesizePlanFromActionItems(items: unknown[]): ActionPlan {
  const total = items.length;
  const steps: ActionPlan["steps"] = items.map((raw, idx) => {
    let description: string;
    let agent: string | undefined;
    let hasDeps = false;
    if (typeof raw === "string") {
      description = raw;
    } else if (raw && typeof raw === "object") {
      const o = raw as Record<string, unknown>;
      const step = typeof o.step === "string" ? o.step : "";
      const owner = typeof o.owner_lens === "string" ? o.owner_lens : undefined;
      const time = typeof o.time_estimate === "string" ? ` (${o.time_estimate})` : "";
      const accept = typeof o.acceptance_criteria === "string" ? ` — accept: ${o.acceptance_criteria}` : "";
      description = step ? `${step}${time}${accept}` : JSON.stringify(o).slice(0, 200);
      agent = owner;
      const deps = o.depends_on;
      hasDeps =
        (Array.isArray(deps) && deps.length > 0) ||
        (typeof deps === "string" && deps.trim().length > 0 && deps !== "none");
    } else {
      description = String(raw);
    }
    const inFirstHalf = idx < total / 2;
    const inLastThird = idx >= (total * 2) / 3;
    const priority: "high" | "medium" | "low" =
      hasDeps || inLastThird ? (inLastThird ? "low" : "medium") : inFirstHalf ? "high" : "medium";
    return { description, agent, priority };
  });
  // Complexity heuristic: ≤4 steps trivial, 5-9 moderate, ≥10 complex.
  const complexity: "trivial" | "moderate" | "complex" = total <= 4 ? "trivial" : total <= 9 ? "moderate" : "complex";
  return {
    steps,
    estimatedComplexity: complexity,
    prerequisites: [],
  };
}
