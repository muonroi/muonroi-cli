/**
 * Council steps R4-R5 — the debate plan.
 *
 * ONE job: decide whether the debate researches (caller override, external topic or
 * the leader's call), load the EE warnings, let the leader plan the stances and the
 * output shape, seat the stances on the panel, and keep the critic off the plan
 * author's model; stop when the user cancels.
 */
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import type { CouncilRunEnv, CouncilRunState, CouncilStepResult } from "./council-run-state.js";
import type { CouncilBrief } from "./council-step-brief.js";
import type { CouncilPanel } from "./council-step-roster.js";
import { reflectReplacementInTierDecision, separateCriticFromAuthor } from "./critic-author.js";
import { evaluateResearchNeed } from "./debate.js";
import { planDebate } from "./debate-planner.js";
import { buildCouncilCandidatePool } from "./leader.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import type { DebatePlan } from "./types.js";

/** How the debate is shaped before the launch card. */
export interface CouncilDebatePlanResult {
  researchSkipOverride: boolean;
  /** The leader's research verdict, reused by runDebate; undefined = let runDebate decide. */
  leaderNeedsResearch: boolean | undefined;
  debatePlan: DebatePlan;
}

export async function* runDebatePlanStep(
  env: CouncilRunEnv,
  state: CouncilRunState,
  panel: CouncilPanel,
  brief: CouncilBrief,
): AsyncGenerator<StreamChunk, CouncilStepResult<CouncilDebatePlanResult>, unknown> {
  const { options, stats, costAware, llm, userAborted, terminalDone, onDegraded } = env;
  const { leaderModelId, pinnedMembers, panelPool, leaderSelectedPanel } = panel;
  const { conversationContext, repoIsEmpty, active, spec, pilCtx, externalTopic, experienceMode, eePromise } = brief;
  // ── Research-need check + user override ────────────────────────────────────
  // Leader-LLM decides if research is required. If yes, give the user a chance
  // to skip — research is the slowest part of council and trivial questions
  // (e.g. "what did we just decide?") should not pay that cost.
  // When the caller (sprint-planning) already has product-level research from
  // CB-1, skip the second research pass entirely: force researchSkipOverride so
  // runDebate does not re-run it, and short-circuit leaderNeedsResearch to false.
  const researchSkipOverride = options?.skipResearch === true;
  // Hoisted so the leader's research decision can be reused by runDebate instead
  // of re-running the classifier LLM call (see CouncilConfig.leaderNeedsResearch).
  // Stays undefined if the classifier throws — fail-open: runDebate re-evaluates.
  let leaderNeedsResearch: boolean | undefined;
  if (options?.skipResearch) {
    leaderNeedsResearch = false;
    yield { type: "council_meta", councilMeta: { researchMode: false } };
  } else if (externalTopic) {
    // Gate A already short-circuits research inside runDebate for external
    // topics — consulting the leader here would be a wasted LLM call whose
    // answer can never be acted on. Skip it and set the signal directly.
    leaderNeedsResearch = false;
    yield { type: "council_meta", councilMeta: { researchMode: false } };
  } else {
    try {
      const needGen = evaluateResearchNeed(spec, leaderModelId, conversationContext, llm, costAware, onDegraded);
      let needStep: IteratorResult<StreamChunk, boolean>;
      do {
        needStep = await needGen.next();
        if (!needStep.done && needStep.value) yield needStep.value;
      } while (!needStep.done);
      leaderNeedsResearch = needStep.value;
      if (leaderNeedsResearch !== undefined) {
        yield { type: "council_meta", councilMeta: { researchMode: leaderNeedsResearch } };
      }

      // ROI: the leader already decided research is needed and the card's default
      // was always "run research" — asking the user to confirm is a rubber-stamp
      // (measured 0 information at real cost). Auto-proceed with research; the
      // leaderNeedsResearch signal still flows to runDebate. researchSkipOverride
      // stays false. (Deliberately no card — see council-UX ROI pass.)
      if (leaderNeedsResearch) {
        yield {
          type: "content",
          content: `\n  ↳ Leader recommends research${repoIsEmpty ? " (empty workspace — internet-first if a web tier is reachable)" : " (codebase-first)"} — running it.\n`,
        };
      }
    } catch (err) {
      // fail-open — leaderNeedsResearch stays undefined so runDebate re-evaluates.
      // Not recorded as a degraded step: runDebate re-asks the leader, and that
      // evaluation records its own research_need fallback if it fails too.
      console.error(`[council] research-need pre-check failed (fail-open): ${(err as Error)?.message}`);
    }
  }

  // Await EE pre-fetch (started in parallel with clarifier — latency already hidden)
  const eeResult = await eePromise;
  if (eeResult.warnings.length > 0) {
    yield {
      type: "content",
      content: `\n> [Experience] ${eeResult.warnings.length} past warning(s) loaded — Experience Auditor will calibrate debate.\n`,
    };
  }

  if (userAborted()) {
    yield { type: "content", content: "\n> Council cancelled by user.\n" };
    yield* terminalDone();
    return { halted: true };
  }

  // ── Phase B.5: Leader plans the debate (stances + output shape) ─────────────
  const planStartMs = Date.now();
  yield phaseStart({
    phaseId: "phase:debate-plan",
    kind: "debate_plan",
    label: "Debate plan",
    detail: "stances + output shape",
  });
  const planGenerator = planDebate(
    spec,
    leaderModelId,
    llm,
    eeResult.warnings,
    experienceMode,
    pilCtx?.taskType ?? undefined,
    pilCtx?.complexityTier ?? undefined,
    options?.signal,
    onDegraded,
  );
  let planStep: IteratorResult<StreamChunk, import("./types.js").DebatePlan>;
  do {
    planStep = await planGenerator.next();
    if (!planStep.done && planStep.value) yield planStep.value;
  } while (!planStep.done);
  const debatePlan = planStep.value;
  yield phaseDone({
    phaseId: "phase:debate-plan",
    kind: "debate_plan",
    label: "Debate plan",
    startedAt: planStartMs,
    detail: `${debatePlan.stances.length} stances · shape: ${debatePlan.outputShape.kind}`,
  });
  yield {
    type: "council_info_card",
    councilInfoCard: {
      title: "Debate Plan",
      sections: [
        { heading: "Intent", body: debatePlan.intentSummary },
        {
          heading: "Proposed Stances",
          body: debatePlan.stances
            .map((s) => `- ${s.name} — ${s.lens}${s.focus ? ` (focus: ${s.focus})` : ""}`)
            .join("\n"),
        },
        {
          heading: `Output Shape (${debatePlan.outputShape.kind})`,
          body: debatePlan.outputShape.sections.map((s) => `- ${s.key} → ${s.heading}`).join("\n"),
        },
      ],
    },
  };
  // Assign stances to active participants in proposal order; extras keep no stance.
  for (let i = 0; i < active.length && i < debatePlan.stances.length; i++) {
    active[i] = { ...active[i], stance: debatePlan.stances[i] };
  }
  // Trim active to the number of stances proposed (avoid orphan participants).
  if (debatePlan.stances.length >= 2 && debatePlan.stances.length < active.length) {
    active.length = debatePlan.stances.length;
  }
  // F6 — a model critiquing its own plan is a weaker critic: move the adversarial stance(s) off
  // the plan author's model (model swap, else a tier-policy-compliant pool model). The author
  // is the dispatching main's model for a detached plan-review council (see critic-author.ts).
  if (options?.planAuthorModelId) {
    try {
      const pool = panelPool ?? (await buildCouncilCandidatePool(active));
      const separated = separateCriticFromAuthor({
        active,
        authorModelId: options.planAuthorModelId,
        leaderModelId,
        pool,
        pinned: pinnedMembers,
        isBlocked: (id) => llm.isModelBlocked?.(id) === true,
      });
      active.splice(0, active.length, ...separated.active);
      if (separated.criticIsAuthor) state.criticIsAuthor = true;
      state.panelTierDecision = reflectReplacementInTierDecision(
        state.panelTierDecision,
        separated.changes,
        new Set(separated.active.map((p) => p.model)),
        pool,
        pinnedMembers,
        leaderSelectedPanel ? "leader_selection" : "default_roster",
      );
      if (separated.changes.length > 0 || separated.criticIsAuthor) {
        logger.info("orchestrator", "[council] critic stance kept off the plan author's model", {
          authorModelId: options.planAuthorModelId,
          changes: separated.changes,
          criticIsAuthor: separated.criticIsAuthor,
        });
      }
    } catch (err) {
      // The separation is a quality guard, not a gate: keep the stance assignment, but say so.
      logger.error("orchestrator", "[council] critic/author separation failed, keeping the stance assignment", {
        authorModelId: options.planAuthorModelId,
        error: describeError(err).message,
      });
    }
  }
  stats.phases.push({ name: "plan_debate", durationMs: Date.now() - planStartMs });

  if (userAborted()) {
    yield { type: "content", content: "\n> Council cancelled by user.\n" };
    yield* terminalDone();
    return { halted: true };
  }
  return { halted: false, researchSkipOverride, leaderNeedsResearch, debatePlan };
}
