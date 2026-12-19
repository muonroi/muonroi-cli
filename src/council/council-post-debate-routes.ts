/**
 * Post-debate re-synthesis routes (step R10c).
 *
 * ONE job: act on a post-debate answer that re-runs synthesis on the same debate —
 * retry (compact prompt), a follow-up question, the sprint plan lock (reusing the
 * outcome's action items when there are enough, P7), or refining the sections the
 * debate left empty. Each route writes the new outcome to the run state. The
 * implement route lives in council-plan-handoff.ts.
 */
import { idealTrace } from "../product-loop/ideal-trace.js";
import type { StreamChunk } from "../types/index.js";
import type { CouncilPostDebateContext } from "./council-run-state.js";
import { runPlanning } from "./planner.js";
import type { ActionPlan, EnhancedCouncilOutcome } from "./types.js";

/** retry_synthesis — re-synthesize from final positions only. */
export async function* runRetrySynthesis(ctx: CouncilPostDebateContext): AsyncGenerator<StreamChunk, void, unknown> {
  const { env, state, leaderModelId, spec, pilCtx, debatePlan, debateState } = ctx;
  const { respondToPreflight, llm } = env;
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
}

/** A follow-up: the user's own text, or the topic a bare `ask_followup` pick implies. */
export async function* runFollowupSynthesis(
  ctx: CouncilPostDebateContext,
  answer: string,
  followupTopic: string,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { env, state, leaderModelId, spec, pilCtx, debatePlan, debateState } = ctx;
  const { respondToPreflight, llm } = env;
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
}

/** Sprint planning — lock the plan and hand it back to the sprint runner (never executes here). */
export async function* runSprintPlanLock(ctx: CouncilPostDebateContext): AsyncGenerator<StreamChunk, void, unknown> {
  const { env, state, leaderModelId, spec, pilCtx, debatePlan, debateState } = ctx;
  const { sessionId, respondToPreflight, stats, llm } = env;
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
      content: "\n> Plan locked — sprint runner will execute planning → implementation → verification → judgment.\n",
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
}

/** refine — ask for each empty section, then re-synthesize with the answers injected. */
export async function* runRefineSections(
  ctx: CouncilPostDebateContext,
  refinementTopics: string[],
): AsyncGenerator<StreamChunk, void, unknown> {
  const { env, state, leaderModelId, spec, pilCtx, debatePlan, debateState, randomUUID } = ctx;
  const { respondToQuestion, respondToPreflight, llm } = env;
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
}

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
