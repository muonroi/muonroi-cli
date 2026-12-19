/**
 * Post-debate card data (step R10a) — pure: no yields, no writes.
 *
 * ONE job: turn the synthesized outcome into what the post-debate card shows — the
 * confidence badge and its reason, the option set with its honest default (unmet
 * criteria, weak grounding, a degraded run, a recorded dissent), and the card header.
 * council-post-debate-ask.ts asks it; council-post-debate-routes.ts and
 * council-plan-handoff.ts act on the answer.
 */
import { turnWantsImplementation as turnWantsImplementationSignal } from "../pil/turn-intent.js";
import {
  pickPostDebateRecommendation,
  resolvePostDebateDefaultIndex,
  resolveRunKind,
  summarizeCriteriaOutcome,
} from "./council-post-debate.js";
import type { CouncilPostDebateContext } from "./council-run-state.js";
import { capConfidenceForDegraded, degradingSteps, formatDegradedLine, hasDegradingStep } from "./degraded.js";
import { formatRunReceipt, pickLoudestDissent } from "./run-receipt.js";

type PostDebateOption = { label: string; description: string; value: string; kind: "choice" | "freetext" };

/** Everything the post-debate card and its answer routing read. */
export interface PostDebateCard {
  refinementTopics: string[];
  questionId: string;
  hasEmptySections: boolean;
  synthesisFailed: boolean;
  critOutcome: ReturnType<typeof summarizeCriteriaOutcome>;
  inconclusive: boolean;
  baseOptions: PostDebateOption[];
  defaultIndex: number;
  degradedRerunPinned: boolean;
  dissent: ReturnType<typeof pickLoudestDissent>;
  recommendReason: string;
  runReceipt: string;
  costLine: string;
  confidenceBadge: string;
  confidenceReason: string;
  headerBlock: string;
}

export function buildPostDebateCard(ctx: CouncilPostDebateContext): PostDebateCard {
  const { state, debatePlan, randomUUID } = ctx;
  const refinementTopics: string[] = [];
  if (state.outcome) {
    if (state.outcome.sections) {
      for (const [key, val] of Object.entries(state.outcome.sections)) {
        const strVal = typeof val === "string" ? val : Array.isArray(val) ? val.join("") : JSON.stringify(val);
        if (!strVal || strVal.trim().length === 0) {
          const sectionLabel = debatePlan.outputShape.sections.find((s) => s.key === key)?.heading ?? key;
          refinementTopics.push(sectionLabel);
        }
      }
    }
  }

  const questionId = randomUUID();
  const hasPlan = state.plan && state.plan.steps.length > 0;
  const hasEmptySections = refinementTopics.length > 0;

  const confidence = buildPostDebateConfidence(ctx);
  const { synthesisFailed, confidenceBadge, confidenceReason } = confidence;
  const options = buildPostDebateOptions(ctx, { ...confidence, hasEmptySections, hasPlan, refinementTopics });
  const pinned = pinPostDebateDefault(ctx, { ...confidence, ...options });
  const header = buildPostDebateHeader(ctx, { ...confidence, ...options, ...pinned });
  return {
    refinementTopics,
    questionId,
    hasEmptySections,
    synthesisFailed,
    critOutcome: options.critOutcome,
    inconclusive: options.inconclusive,
    baseOptions: options.baseOptions,
    defaultIndex: pinned.defaultIndex,
    degradedRerunPinned: pinned.degradedRerunPinned,
    dissent: pinned.dissent,
    recommendReason: pinned.recommendReason,
    runReceipt: header.runReceipt,
    costLine: header.costLine,
    confidenceBadge,
    confidenceReason,
    headerBlock: header.headerBlock,
  };
}

type PostDebateConfidence = ReturnType<typeof buildPostDebateConfidence>;

/** Confidence badge + reason from evidence density, capped for a degraded run (CQ-6, F3). */
function buildPostDebateConfidence(ctx: CouncilPostDebateContext) {
  const { env, state, debateState } = ctx;
  const { degraded } = env;
  // ── Confidence badge (CQ-6) ──────────────────────────────────────────
  const evidenceDensity = debateState.finalEvidenceDensity ?? 0;
  const taggedClaims = debateState.finalTaggedClaims ?? 0;
  const synthesisFailed = !!state.synthesisFailReason || !state.outcome || state.synthesisText.trim().length < 20;
  // "Not measured" ≠ "0%". When the debate emitted zero tagged claims the
  // density formula returns 0 by convention, but that means grounding was
  // never measured — not that every claim was refuted. Surfacing "Low 0%"
  // there reads as a scoring failure on debates that are actually fine
  // (session de4bafe5ecb7). Only applies when synthesis itself succeeded.
  // Also treat a genuine 0 density (tags emitted but none resolved to a
  // citation) as "not measured" rather than a literal "Low 0%" score — a
  // bare 0% reads as a scoring failure on debates that were degraded (e.g.
  // the debate model tripped the tool-verification circuit breaker and ran
  // tool-free, so no claims could be grounded). Session 65b66c99ed36.
  const confidenceNotMeasured = !synthesisFailed && (taggedClaims === 0 || evidenceDensity === 0);
  // Density-only level: drives the badge/reason wording. `confidenceLevel`
  // (capped at "low" for a degraded run, F3) drives every decision below.
  const densityLevel: "high" | "medium" | "low" = synthesisFailed
    ? "low"
    : evidenceDensity >= 0.6
      ? "high"
      : evidenceDensity >= 0.3
        ? "medium"
        : "low";
  const confidenceLevel: "high" | "medium" | "low" = capConfidenceForDegraded(densityLevel, degraded);

  // When synthesis genuinely failed, asking blind clarification questions
  // ("what should go in Agreed Approach?") is useless — the user can't be
  // expected to do the synthesizer's job. Surface WHY confidence is low
  // and offer concrete recovery actions instead.
  const confidenceReasonBase: string = synthesisFailed
    ? (state.synthesisFailReason ??
      "The synthesizer produced no usable output. The debate exchanges above are still readable, but no structured outcome could be extracted.")
    : confidenceNotMeasured
      ? "The debate produced no explicitly tagged claims ([CONFIRMED]/[REFUTED]/[UNVERIFIED]), so evidence grounding could not be measured — this is NOT a 0% score. The exchanges above may still be substantive; read them directly, or re-run with research enabled to force citations."
      : densityLevel === "low"
        ? `Only ${(evidenceDensity * 100).toFixed(0)}% of claims in the final round carried citations or were resolved — most positions remained asserted without backing evidence.`
        : densityLevel === "medium"
          ? `${(evidenceDensity * 100).toFixed(0)}% of claims carried citations or were resolved — some open points remain.`
          : `${(evidenceDensity * 100).toFixed(0)}% of claims were cited or resolved.`;
  const confidenceReason: string = hasDegradingStep(degraded)
    ? `Leader control steps fell back to defaults (${degradingSteps(degraded)
        .map((d) => `${d.phase}: ${d.reason}`)
        .join("; ")}), so confidence is capped at low. ${confidenceReasonBase}`
    : confidenceReasonBase;

  const degradedBadge = formatDegradedLine(degraded);
  const confidenceBadgeBase = synthesisFailed
    ? `❌ Synthesis failed — confidence cannot be computed`
    : confidenceNotMeasured
      ? `◐ Confidence not measured — the debate emitted no tagged claims`
      : densityLevel === "high"
        ? `✅ High confidence (evidence density ${evidenceDensity.toFixed(2)})`
        : densityLevel === "medium"
          ? `⚠ Medium confidence (evidence density ${evidenceDensity.toFixed(2)})`
          : `⚠ Low confidence (evidence density ${evidenceDensity.toFixed(2)})`;
  const confidenceBadge = degradedBadge
    ? `⚠ ${degradedBadge} — confidence capped at low (${confidenceBadgeBase})`
    : confidenceBadgeBase;
  return {
    synthesisFailed,
    confidenceNotMeasured,
    densityLevel,
    confidenceLevel,
    confidenceReason,
    confidenceBadge,
  };
}

type PostDebateOptionSet = ReturnType<typeof buildPostDebateOptions>;

/** The option set: model-first next actions or the deterministic fallback, canonicalized. */
function buildPostDebateOptions(
  ctx: CouncilPostDebateContext,
  input: PostDebateConfidence & {
    hasEmptySections: boolean;
    hasPlan: boolean | null;
    refinementTopics: string[];
  },
) {
  const { env, state, spec, pilCtx, debateState } = ctx;
  const { options } = env;
  const { synthesisFailed, confidenceLevel, hasEmptySections, hasPlan, refinementTopics } = input;
  // F1 — did the debate actually satisfy its PINNED success criteria? This is
  // distinct from evidence density (a confidently-worded synthesis can still
  // leave every criterion open). When criteria remain unmet on a successful
  // synthesis the outcome is provisional, and the card must not recommend
  // committing (implement/plan/save) as if it were settled.
  const critOutcome = summarizeCriteriaOutcome(
    spec.successCriteria ?? [],
    debateState.finalCriteriaMet,
    debateState.finalCriteriaDeferred,
  );
  const inconclusive = !synthesisFailed && critOutcome.inconclusive;

  // The run's authoritative intent kind (launch-card lock wins — see
  // resolveRunKind's doc comment). Reused below by resolvePostDebateDefaultIndex
  // (Amendment A2) so the fallback ranking reads the same lock the
  // recommendation itself was computed from — a single source, not two.
  const runKind = resolveRunKind(spec.intentKind, state.synthesisText);

  // Session 115a59c9bb9e/49f6b8c1d8d6 — the intent signal reachable at this
  // call site beyond the council's own locked `runKind`. `pilCtx` (set
  // earlier in this function from `runPipeline`) carries the PIL
  // classification of THIS turn's raw message, independent of when the
  // debate's launch card locked its shape. Shared with
  // src/orchestrator/settled-synthesis-gate.ts's suppression gate so the
  // two can never disagree about what counts as implementation-shaped —
  // see pil/turn-intent.ts for the full rule.
  const turnWantsImplementation = turnWantsImplementationSignal(pilCtx);

  // Recommendation surfaced to the user as the default action. The
  // implementation_plan-vs-decision/evaluation split lives in
  // pickPostDebateRecommendation (issue #3 — see its doc comment).
  const recommendation = pickPostDebateRecommendation({
    synthesisFailed,
    hasEmptySections,
    refinementTopics,
    confidenceLevel,
    hasPlan: !!hasPlan,
    outputKind: runKind,
    criteriaUnmet: inconclusive ? critOutcome.unmetLabels.length : 0,
    turnWantsImplementation,
  });

  const baseOptions: Array<{ label: string; description: string; value: string; kind: "choice" | "freetext" }> = [];

  // Model-first post-debate options. The leader synthesis picks intent-fit
  // next actions (a bug investigation, evaluation, plan, and pure discussion
  // each warrant different follow-ups — the old fixed "accept / research /
  // apply" menu was wrong regardless of intent). Fall back to the
  // deterministic set on synthesis failure or when the model emitted none.
  const modelActions =
    !synthesisFailed && state.outcome?.nextActions && state.outcome.nextActions.length > 0
      ? state.outcome.nextActions
      : null;

  if (modelActions) {
    for (const a of modelActions) {
      // "implement" no longer needs a separate plan artifact — an analysis /
      // decision synthesis IS the spec (postDebateContinuation loads it and
      // runs the normal plan→change→verify workflow). The old `!hasPlan` drop
      // is why a decision-to-change-code debate had NO build path and the
      // user's "implement"-labelled pick did nothing (session 8191ecaee149).
      baseOptions.push({
        label: a.label,
        // Description is the model's own `reason` (model-first — no hardcoded
        // per-action prose). If the model was terse and omitted it, repeat
        // the label rather than inventing system copy.
        description: a.reason && a.reason.length > 0 ? a.reason : a.label,
        value: a.action,
        kind: a.action === "ask_followup" ? "freetext" : "choice",
      });
    }
    // Context-only option the model doesn't own — surfaced when the debate
    // left shape sections empty.
    if (hasEmptySections) {
      baseOptions.push({
        label: `Refine: ${refinementTopics.join(", ")}`,
        description: `Answer questions about ${refinementTopics.length} unresolved aspect(s)`,
        value: "refine",
        kind: "choice",
      });
    }
    // Guarantee an escape hatch even if the model omitted one.
    if (!baseOptions.some((o) => o.value === "save_exit" || o.value === "continue_session")) {
      baseOptions.push({
        label: "Save & Exit",
        description: "Save the debate outcome and finish",
        value: "save_exit",
        kind: "choice",
      });
    }
  } else {
    // ── Fallback: deterministic option set ──────────────────────────────
    if (synthesisFailed) {
      baseOptions.push({
        label: "Retry Synthesis (compact)",
        description:
          "Re-synthesize from final positions only (drop full exchange history). Fastest recovery from provider timeouts.",
        value: "retry_synthesis",
        kind: "choice",
      });
    }

    baseOptions.push({
      label: "Save & Exit",
      description: synthesisFailed
        ? "Save raw debate exchanges as-is; no structured outcome will be persisted"
        : "Save the debate outcome and finish",
      value: "save_exit",
      kind: "choice",
    });

    if (hasEmptySections && !synthesisFailed) {
      baseOptions.push({
        label: `Refine: ${refinementTopics.join(", ")}`,
        description: `Answer questions about ${refinementTopics.length} unresolved aspect(s)`,
        value: "refine",
        kind: "choice",
      });
    }

    // CQ-3: free-text follow-up to the council on the same debate context.
    baseOptions.push({
      label: "Ask Council a follow-up",
      description: "Pose a new question that re-uses this debate's context (no new clarification).",
      value: "ask_followup",
      kind: "freetext",
    });

    if (!synthesisFailed) {
      baseOptions.push({
        label: "Start Implementation",
        description: "Load the council conclusion as the spec and build it (plan → change → verify)",
        value: "implement",
        kind: "choice",
      });
    }
  }

  // Canonicalize the post-analysis choices to the user's mental model:
  // IMPLEMENT / CONTINUE / SAVE (session 8191ecaee149 redesign).
  //   (a) "ask a follow-up" and "continue with council context" are the same
  //       thing to the user (both = keep the session going with the debate as
  //       context), so collapse a generic ask_followup into continue_session.
  //       A pinned criteria-recovery follow-up is added LATER (inconclusive /
  //       lowGrounding) and is intentionally distinct, so this only affects
  //       the base set built above.
  //   (b) guarantee a CONTINUE option exists.
  //   (c) offer IMPLEMENT whenever the synthesis is substantive (grounded &
  //       conclusive) — the conclusion IS the spec, no plan artifact needed.
  if (!options?.sprintPlanningMode) {
    const CONTINUE_OPT = {
      label: "Continue with council context",
      description: "Return to the composer — your next message keeps this debate's conclusion as context.",
      value: "continue_session",
      kind: "choice" as const,
    };
    const hasContinue = baseOptions.some((o) => o.value === "continue_session");
    for (let i = baseOptions.length - 1; i >= 0; i--) {
      if (baseOptions[i].value !== "ask_followup") continue;
      if (hasContinue)
        baseOptions.splice(i, 1); // merged away — continue already covers it
      else baseOptions[i] = { ...CONTINUE_OPT }; // convert the lone follow-up into continue
    }
    if (!baseOptions.some((o) => o.value === "continue_session")) baseOptions.push({ ...CONTINUE_OPT });
    if (!synthesisFailed && !inconclusive && !baseOptions.some((o) => o.value === "implement")) {
      // Insert at index 1, NOT 0 — the model's own best-first pick (index 0)
      // stays first. resolvePostDebateDefaultIndex (Amendment A2) no longer
      // reads list position for its primary answer — it looks up
      // `recommendation.value` by VALUE — so this insertion position only
      // affects list-order fallbacks, not the normal default. We only
      // GUARANTEE the build path is present + prominent; we don't override
      // the model's judgment that building wasn't the recommended next move.
      baseOptions.splice(1, 0, {
        label: "Start Implementation",
        description: "Load the council conclusion as the spec and build it (plan → change → verify)",
        value: "implement",
        kind: "choice",
      });
    }
  }
  return { critOutcome, inconclusive, runKind, recommendation, baseOptions };
}

type PostDebatePinned = ReturnType<typeof pinPostDebateDefault>;

/** Pins the honest default (unmet criteria, weak grounding, degraded run), offers the dissent. */
function pinPostDebateDefault(ctx: CouncilPostDebateContext, input: PostDebateConfidence & PostDebateOptionSet) {
  const { env, debateState } = ctx;
  const { options, degraded } = env;
  const {
    synthesisFailed,
    confidenceNotMeasured,
    densityLevel,
    critOutcome,
    inconclusive,
    runKind,
    recommendation,
    baseOptions,
  } = input;
  // F1 — when the pinned criteria were not met, the model's best-first action
  // (or the deterministic default) may be a commit/hand-back-the-decision step
  // that treats the outcome as settled. Pin a criteria-aware "keep working"
  // option at the front and make it the default so the recommended next move
  // is honest about the unmet bar. Reuses ask_followup routing (freetext,
  // re-runs on this debate's context) — no new downstream action. Deduped so
  // the list never shows two ask_followup rows.
  if (inconclusive) {
    const openList = critOutcome.unmetLabels.join("; ");
    const n = critOutcome.unmetLabels.length;
    for (let i = baseOptions.length - 1; i >= 0; i--) {
      if (baseOptions[i].value === "ask_followup") baseOptions.splice(i, 1);
    }
    baseOptions.unshift({
      label: `Keep working the ${n} unmet criteri${n === 1 ? "on" : "a"}`,
      description: `Still open: ${openList}. Pose a targeted follow-up to close ${n === 1 ? "it" : "them"} before committing.`,
      value: "ask_followup",
      kind: "freetext",
    });
  }

  // A2 — synthesis succeeded but grounding is weak (density 0 / low /
  // "not measured"). The honest next move is to RAISE confidence, not to
  // commit or to ask a blind clarification — the user reported the askcard
  // asked "clarify more?" without saying WHAT would help. Pin a guided
  // follow-up that names the concrete confidence-raising ask (make the
  // council cite/verify its weakest claims) and make it the default.
  // Reuses ask_followup routing (freetext, re-runs on this debate's
  // context) — no new downstream action. Skipped when `inconclusive`
  // already pinned a criteria-aware follow-up, or when synthesis failed
  // (the retry_synthesis path owns that recovery).
  // Density-only (`densityLevel`), like the badge: a degraded run is capped at
  // "low" for decisions, but its grounding is what the density says — the
  // degraded case gets its own re-run option below (F3 I5).
  const lowGrounding = !synthesisFailed && !inconclusive && (confidenceNotMeasured || densityLevel === "low");
  if (lowGrounding) {
    for (let i = baseOptions.length - 1; i >= 0; i--) {
      if (baseOptions[i].value === "ask_followup") baseOptions.splice(i, 1);
    }
    baseOptions.unshift({
      label: "Raise confidence — have the council cite & verify",
      description:
        "Grounding is weak: no claims were cited or resolved, so evidence density stayed at 0. Pose a follow-up that forces the council to back its weakest claims against the codebase or sources — that lifts confidence instead of committing on thin evidence.",
      value: "ask_followup",
      kind: "freetext",
    });
  }

  // F3 I5 — a DEGRADED run (leader control steps fell back to defaults)
  // cannot be repaired from this card: every option here re-uses the same
  // degraded debate (follow-up = one re-synthesis, implement = a paid
  // planner draft that plan review then refuses). Say so and make stopping
  // the default; "implement" is withdrawn so no paid call is spent on a plan
  // that cannot be admitted. Re-running /council is the real fix.
  const degradedRerunPinned = hasDegradingStep(degraded) && !synthesisFailed;
  if (degradedRerunPinned) {
    for (let i = baseOptions.length - 1; i >= 0; i--) {
      if (baseOptions[i].value === "implement" || baseOptions[i].value === "save_exit") baseOptions.splice(i, 1);
    }
    baseOptions.unshift({
      label: "Stop — council degraded; rerun /council later",
      description: `${formatDegradedLine(degraded)}: leader control step(s) fell back to defaults, so this outcome is not a full council decision and cannot be admitted as a plan. Save the notes and stop; rerun /council once the leader provider is healthy.`,
      value: "save_exit",
      kind: "choice",
    });
  }

  // S8 — offer the recorded dissent as its own topic. Only when a panelist
  // ended the run explicitly opposing a criterion: the option names a real
  // position from the stance snapshot, so it can never invent an objection
  // nobody made. Appended (not pinned) — re-arguing one objection is a
  // deliberate choice, not the default next move.
  //
  // This is the one exemption to the "never two ask_followup rows" rule
  // above. That rule exists so two GENERIC follow-ups don't sit next to each
  // other; this row names a specific panelist and criterion, so it reads as
  // a different question, and it routes identically (freetext re-run on this
  // debate's context) so nothing downstream has to disambiguate.
  const dissent = pickLoudestDissent(
    debateState.finalStanceRows,
    debateState.active.map((p) => p.stance?.name ?? p.role),
  );
  if (dissent && !options?.sprintPlanningMode) {
    baseOptions.push({
      label: `Re-run with ${dissent.role}'s objection as the topic`,
      description: dissent.split
        ? `${dissent.role} still opposes "${dissent.criterion}": ${dissent.split}`
        : `${dissent.role} ended the debate still opposing "${dissent.criterion}".`,
      value: "ask_followup",
      kind: "freetext",
    });
  }

  // Amendment A2 (session 115a59c9bb9e/49f6b8c1d8d6) — defaultIndex must
  // point at the SAME option that `recommendLine`'s label and reason
  // describe. See resolvePostDebateDefaultIndex's doc comment for why A1's
  // "first eligible option in list order" rule is gone: it computed the
  // default independently of `recommendation`, so the two could (and did)
  // disagree — the card once showed label "Save & Exit" next to a reason
  // written for "refine".
  //
  // inconclusive/lowGrounding keep the hardcoded 0 they had before A1: both
  // branches unshift a fresh `ask_followup` option ("Keep working the N
  // unmet criteria" / "Raise confidence — have the council cite & verify",
  // built in the two `if` blocks directly above this one) as the honest
  // default regardless of intent, and that option IS index 0 by
  // construction (unshift), so there is nothing for
  // resolvePostDebateDefaultIndex to resolve.
  const defaultIndex =
    inconclusive || lowGrounding || degradedRerunPinned
      ? 0
      : resolvePostDebateDefaultIndex(baseOptions, runKind, recommendation.value);
  // Single source for BOTH the label (`recommendLine` below) and the
  // reason: whatever option ended up at `defaultIndex` — never
  // `recommendation.reason` read independently of it — so the two can
  // never again name different options. `?? recommendation.reason` is
  // purely a defensive fallback for the (should-never-happen) case of an
  // empty `baseOptions`.
  const recommendReason = baseOptions[defaultIndex]?.description ?? recommendation.reason;
  return { degradedRerunPinned, dissent, defaultIndex, recommendReason };
}

/** The card header: heading, badge, run receipt, cost, why, outcome line, recommendation. */
function buildPostDebateHeader(
  ctx: CouncilPostDebateContext,
  input: PostDebateConfidence & PostDebateOptionSet & PostDebatePinned,
) {
  const { env, leaderModelId, debateState } = ctx;
  const { sessionId, councilCostLine } = env;
  const {
    synthesisFailed,
    confidenceBadge,
    confidenceReason,
    critOutcome,
    inconclusive,
    recommendation,
    baseOptions,
    defaultIndex,
    recommendReason,
  } = input;
  const runReceipt = formatRunReceipt({
    rounds: debateState.roundCount,
    turns: debateState.archive?.length ?? 0,
    criteriaMet: critOutcome.total > 0 ? critOutcome.metCount : undefined,
    criteriaTotal: critOutcome.total,
    ledger: debateState.panelLedger,
    elapsedMs: debateState.elapsedMs,
  });
  const heading = synthesisFailed
    ? "## Debate Synthesis Failed"
    : inconclusive
      ? `## Debate Synthesis — Inconclusive (${critOutcome.metCount}/${critOutcome.total} criteria met)`
      : "## Debate Synthesis Complete";
  // F1 — an explicit provisional-outcome line so the user sees the unmet bar
  // even if they skim past the recommendation.
  // Deferred criteria get their own line: they are the debate's OUTPUT (a
  // spec for work that happens next), not its shortfall. Reporting them under
  // "unmet" is what made a sound 2/4 run read as a failed one.
  const deferredLine =
    critOutcome.deferredLabels.length > 0
      ? `\n\n→ Deferred to implementation (a debate cannot close these — they need the change landed and exercised): ${critOutcome.deferredLabels.join("; ")}.`
      : "";
  const outcomeLine = inconclusive
    ? `\n\n⚠ Outcome: ${critOutcome.metCount}/${critOutcome.total} criteria met. Unmet: ${critOutcome.unmetLabels.join("; ")}. Treat the synthesis as provisional — not a settled decision.${deferredLine}`
    : deferredLine;
  const recommendLine = `**Recommended:** ${baseOptions[defaultIndex]?.label ?? recommendation.value} — ${recommendReason}`;
  // B — the live per-round transcript is cleared from the view at turn end
  // (it renders as a bottom block decoupled from the timeline, so keeping it
  // would mis-order later messages). The full exchange IS persisted though —
  // point the user at it so the rounds aren't "lost" (user report: after a
  // debate the rounds vanish with no way to re-read them). `/council inspect`
  // is a registered slash command that replays [Council Round N] / [Council
  // Memory] from the DB.
  const roundsArchivedLine =
    debateState.roundCount > 0
      ? `\n\n📋 All ${debateState.roundCount} debate round(s) are archived — run \`/council inspect ${sessionId}\` to re-read the full exchange.`
      : "";
  const costLine = councilCostLine();
  const headerBlock = `${heading}\n\n> ${confidenceBadge}${runReceipt ? `\n>\n> **Run:** ${runReceipt}` : ""}${costLine ? `\n>\n> ${costLine}` : ""}\n>\n> **Why:** ${confidenceReason}${outcomeLine}\n\n${recommendLine}${roundsArchivedLine}\n\nLeader: \`${leaderModelId}\`. What would you like to do next?`;
  return { runReceipt, costLine, headerBlock };
}
