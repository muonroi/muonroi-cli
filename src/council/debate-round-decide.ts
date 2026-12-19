/**
 * After-evaluation decisions for one debate round.
 *
 * One job: decide what an evaluated round means for the debate — mid-debate
 * research, the one-time coverage extension, the leader's stop (escalated to the
 * user when pinned criteria are still open), lock-phrase convergence, leader /
 * auto-remedy extensions, the last-round escalation, and the same escalation when
 * the evaluation was unavailable. escalateStop applies the user's choice.
 */
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { absoluteMaxRounds, roundOfCeiling, shouldGrantRoundExtension } from "./debate-budget.js";
import { pickResearchWebModel, researchWithFallback } from "./debate-calls.js";
import {
  autoRemedyWantsExtend,
  COVERAGE_EXTEND_ROUNDS,
  coverageExtensionEnabled,
  escalationWanted,
  leaderAutoRemedyEnabled,
  leaderEscalationEnabled,
  runEscalationPrompt,
  shortCriterion,
  zeroEngagementCriteria,
} from "./debate-conductor.js";
import type { PairExchangeResult } from "./debate-round-exchange.js";
import type { AppliedEvaluation, DebateEnv, DebateLoopEnv, DebateRunState, RoundContext } from "./debate-run-state.js";
import { convergenceRatio } from "./debate-transcript.js";
import { tracedAsync } from "./llm.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import { decideInternetFirst } from "./research-mode.js";
import type { LeaderEvaluation } from "./types.js";

// Shared applier for the two stop-with-unmet boundaries (leader voluntarily
// stopped, or the budget exhausted while stuck/at ceiling). Reassigns the
// loop's round budget on the shared run state (state.maxRounds etc.); returns whether the debate should keep
// going. Caller must have already checked the gate (responder wired, flag on,
// not yet escalated, criteria unmet).
//
// Debt 3 reachability audit: `runEscalationPrompt`'s `respondToQuestion`
// await (below) has no deadline, but it is not reachable from an unattended
// run. Every call site is gated on `config.respondToQuestion &&` before this
// function is even entered (see the three call sites in this file); /ideal's
// sprint-internal `runCouncil` calls set `sprintPlanningMode: true`, which
// council/index.ts:1555 folds into `autoAcceptEscalation` — the `if` right
// below short-circuits before ever calling the responder. /ideal's own
// initial (CB-1) debate and the discovery-council-runner call `runDebate`
// directly and never set `config.respondToQuestion` at all, so the
// `config.respondToQuestion &&` gate at every call site is false and this
// function never runs. Agent-convened councils set `suppressPreDebateCards:
// true`, which also feeds `autoAcceptEscalation`. Only the interactive
// `/council` slash command and the CLI-heuristic auto-council leave this
// live, both with a human present — correct to wait.
async function* escalateStop(
  env: DebateEnv,
  state: DebateRunState,
  stuck: boolean,
  pinnedUnmet: number,
  openList: string[],
): AsyncGenerator<StreamChunk, "extend" | "stop", unknown> {
  const { config } = env;
  state.escalated = true;
  // No interactive user is answering mid-tool-call (agent-convened run), so a
  // blocking escalation card would hang the council. Auto-accept (= conclude
  // with the best synthesis so far) without emitting the card. Mirrors the
  // "empty/failed answer → accept" fallback runEscalationPrompt already uses.
  if (config.autoAcceptEscalation) {
    // D6 — `auto: true` records that NO card was shown, so a persisted
    // artifact can say honestly "auto-accepted" instead of implying a
    // human made this choice.
    state.escalation = { action: "accept", auto: true };
    return "stop";
  }
  const dec = yield* runEscalationPrompt({
    respondToQuestion: config.respondToQuestion!,
    openCriteria: openList,
    pinnedUnmet,
    stuck,
    atAbsoluteMax: state.maxRounds >= absoluteMaxRounds(),
    currentMax: state.maxRounds,
  });
  state.escalation = { action: dec.action, grantedRounds: dec.grantedRounds || undefined };
  if (dec.action === "extend" && dec.grantedRounds > 0) {
    state.maxRounds += dec.grantedRounds;
    state.roundsSinceProgress = 0;
    if (!state.nextTopic) state.nextTopic = `Close the unmet criteria: ${openList.join("; ")}`;
    return "extend";
  }
  return "stop";
}

/** Mid-debate research the leader asked for (or the evaluator forced on weak evidence), fed into every pair log. */
async function* runMidDebateResearch(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
  evaluation: LeaderEvaluation,
): AsyncGenerator<StreamChunk, void, unknown> {
  const {
    llm,
    participants,
    signal,
    fallbackPool,
    repoIsEmpty,
    externalTopic,
    budgetBlocks,
    isolatedTask,
    exchangeLogs,
    enrichedContext,
  } = env;
  const { round } = ctx;
  if (evaluation.needsResearch && evaluation.researchQuery && !externalTopic && !budgetBlocks("mid_research")) {
    const midPhaseId = `phase:mid-research-${round}`;
    const midStart = Date.now();
    const researchCandidate = participants.find((c) => c.role === "research") ?? participants[0];
    // Owner's Part E rule — same web-capability routing as the initial
    // research phase above (pickResearchWebModel), applied to every
    // mid-debate research call too, not just the first one.
    const { model: midResearchModel, webTier: midWebTier } = await pickResearchWebModel(
      researchCandidate.model,
      fallbackPool,
      llm,
    );
    if (midWebTier === "none" && !state.researchWebWarned) {
      state.researchWebWarned = true;
      yield {
        type: "content",
        content:
          `\n> ⚠ Council research: no web-research-native model is reachable and no Tavily key is configured. ` +
          `Researching from the codebase + model knowledge only — no live web findings. ` +
          `Configure a native-web model or a Tavily API key for grounded web research.\n`,
      } as StreamChunk;
    }
    yield phaseStart({
      phaseId: midPhaseId,
      kind: "mid_research",
      label: "Mid-debate research",
      detail: evaluation.researchQuery.slice(0, 80),
    });
    const midTraces: string[] = [];
    const findings = yield* tracedAsync(
      () =>
        researchWithFallback(
          llm,
          midResearchModel,
          evaluation.researchQuery!,
          enrichedContext,
          signal,
          (t) => midTraces.push(t),
          { internetFirst: decideInternetFirst({ webCapable: midWebTier !== "none", repoIsEmpty }) },
          fallbackPool,
          isolatedTask,
        ),
      {
        phase: "research",
        label: "Mid-debate research",
        detail: evaluation.researchQuery.slice(0, 80),
        role: "research",
      },
    );
    // CQ-22: emit mid-debate research tool traces
    for (const trace of midTraces) {
      yield { type: "council_status" as const, content: trace };
    }
    yield phaseDone({
      phaseId: midPhaseId,
      kind: "mid_research",
      label: "Mid-debate research",
      startedAt: midStart,
      detail: evaluation.researchQuery.slice(0, 80),
    });
    // Research may return empty / whitespace-only when tools fail or the
    // model finds nothing concrete. Render a visible marker so the user
    // sees that research happened but produced nothing — earlier sessions
    // showed a bare "### Mid-debate Research" with empty body which
    // looked like a rendering bug.
    const trimmedFindings = (findings ?? "").trim();
    const renderedFindings =
      trimmedFindings.length > 0
        ? trimmedFindings
        : "_No new evidence found — the research call returned no content. " +
          "This usually means the model could not verify the disputed claim with the available tools._";
    yield { type: "content", content: `\n### Mid-debate Research\n${renderedFindings}\n` };
    // Only feed real findings back into the exchange logs — empty/placeholder
    // text would bloat context without adding signal.
    if (trimmedFindings.length > 0) {
      for (const log of exchangeLogs.values()) {
        log.push(`[research findings]: ${trimmedFindings}`);
      }
    }
  }
}

export async function* decideAfterEvaluation(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
  evaluation: LeaderEvaluation,
  applied: AppliedEvaluation,
  pairResults: PairExchangeResult[],
): AsyncGenerator<StreamChunk, "stop" | "next", unknown> {
  const { spec, config, budgetBlocks, effectiveCeiling } = env;
  const { round } = ctx;
  const { hasPinned, aligned, alignedDeferred, pinnedUnmet } = applied;
  // Set when the user extends the debate at this round's stop boundary (B4
  // escalation). Guards the convergence-exit below so a user "extend" isn't
  // immediately overridden by a lock-phrase convergence break.
  let userExtendedThisRound = false;
  yield* runMidDebateResearch(env, state, ctx, evaluation);

  // ── Coverage extension (defect (b)) ──────────────────────────────────
  //
  // A pinned criterion NO panelist has spoken to in ANY round is a coverage
  // miss, and until now the leader could see it and do nothing about it: in
  // run mttwpmu8ee5b it wrote "chưa có thảo luận nào về đóng gói NuGet" and
  // the debate still ended on its budget with that criterion open, closing
  // with a request the code could not honour ("re-run with an extended round
  // budget"). Every other extension path was shut: auto-remedy and a
  // leader-requested `extendRounds` both need `maxRounds < effectiveCeiling`
  // (so neither can fire at the kind cap), the interactive escalation needs a
  // `respondToQuestion` channel, and all three sit AFTER the stop-break
  // below — so a leader that says "stop" reaches none of them.
  //
  // This runs BEFORE the stop-break for that reason, and is deliberately
  // allowed past the KIND cap (never past ABSOLUTE_MAX_ROUNDS) — the same
  // licence `ESCALATION_EXTEND_ROUNDS` already has, because a bound that
  // stops at the kind cap is a no-op in exactly the configuration that
  // produced the defect. See COVERAGE_EXTEND_ROUNDS for the bound's defence.
  let coverageExtendedThisRound = false;
  const debateWouldEndNow = !evaluation.shouldContinue || round >= state.maxRounds;
  if (
    debateWouldEndNow &&
    hasPinned &&
    !state.coverageExtensionUsed &&
    coverageExtensionEnabled() &&
    state.maxRounds < absoluteMaxRounds()
  ) {
    // C2b fix — `lastRoundOwnDeferred`, not the carried `lastCriteriaDeferred`
    // (see its declaration above): this gate needs THIS round's own verdict.
    const untouched = zeroEngagementCriteria(state.lastStanceRows, state.lastRoundOwnDeferred);
    if (untouched.length > 0 && !budgetBlocks("coverage_extension")) {
      state.coverageExtensionUsed = true;
      coverageExtendedThisRound = true;
      const newMax = Math.min(absoluteMaxRounds(), Math.max(state.maxRounds, round) + COVERAGE_EXTEND_ROUNDS);
      const granted = newMax - state.maxRounds;
      state.maxRounds = newMax;
      const names = untouched.map((i) => shortCriterion(spec.successCriteria[i], 56));
      const noun = names.length === 1 ? "criterion" : "criteria";
      state.nextTopic = `No panelist has argued these yet — take them head-on: ${names.join("; ")}`;
      yield {
        type: "content",
        content:
          `\n> Leader extending debate by ${granted} round (now ${roundOfCeiling(state.maxRounds, absoluteMaxRounds())}) — ` +
          `${names.length} pinned ${noun} had zero engagement from the whole panel: ${names.join("; ")}.\n`,
      };
      logger.info("orchestrator", "[council] coverage extension granted", {
        round,
        newMax,
        criteria: names,
      });
    }
  }

  if (!evaluation.shouldContinue && !coverageExtendedThisRound) {
    // B4 escalation site 1 — the leader is declaring the debate done. If
    // pinned criteria are still unmet and we have an interactive channel,
    // ask the user before accepting a partial outcome (the "3/5 → stop,
    // synthesize as if done" gap). An "extend" cancels the stop and runs
    // more rounds; accept/rescope confirm it.
    if (
      config.respondToQuestion &&
      leaderEscalationEnabled() &&
      !state.escalated &&
      hasPinned &&
      pinnedUnmet > 0 &&
      // Respect the leader's own verdict: if it declared every criterion met,
      // don't second-guess it with the fuzzy per-criterion alignment (which
      // can miss a match and show a false unmet). Escalate only on a genuine
      // stop-with-unmet the leader itself signalled.
      !evaluation.allCriteriaMet &&
      // FC3 — the escalation's only way forward is more rounds; over budget it is not offered.
      // (An auto-accepted escalation shows no card and always concludes, so it needs no gate.)
      (config.autoAcceptEscalation === true || !budgetBlocks("escalation_extension"))
    ) {
      // Deferred criteria are excluded from the open list too — offering to
      // "extend N rounds to close them" is an offer the debate cannot honour.
      const openList = spec.successCriteria
        .filter((_, i) => !aligned[i] && !alignedDeferred[i])
        .map((c) => shortCriterion(c, 56));
      const outcome = yield* escalateStop(env, state, state.roundsSinceProgress >= 2, pinnedUnmet, openList);
      if (outcome === "extend") {
        userExtendedThisRound = true;
        // Fall through — the loop runs the user-granted rounds. Skip the
        // convergence + auto-remedy stop-logic below (both assume a natural
        // stop); the inter-round summary still runs.
      } else {
        return "stop";
      }
    } else {
      yield {
        type: "content",
        content: `\n> Leader decided: debate sufficient at round ${round}.\n`,
      };
      return "stop";
    }
  }

  // Code-side convergence override. When the latest round had ≥80% of
  // pair-turns containing lock phrases ("everything locked", "fully
  // aligned", "ready to proceed"), we end the debate regardless of
  // leader judgment. The leader's per-round slice (-8 turns) sometimes
  // misses cross-pair convergence frequency; this catches it explicitly.
  //
  // Round 1 exit is gated on the leader confirming no unresolved points
  // remain — convergence vocabulary alone at round 1 isn't enough since
  // the skeptic stance may still surface fresh risks late in the round.
  // From round 2 onward, lock ratio alone is sufficient.
  const lastRoundTurns = pairResults.flatMap((pr) => pr.chunks).map((c) => c.text);
  const lockRatio = convergenceRatio(lastRoundTurns);
  const skepticClean = Array.isArray(evaluation.unresolvedPoints) && evaluation.unresolvedPoints.length === 0;
  const canExitEarly = (round >= 2 && lockRatio >= 0.8) || (round === 1 && lockRatio >= 0.8 && skepticClean);
  // A user "extend" at this round's stop boundary overrides a convergence
  // break — the user explicitly asked for more rounds to close open criteria.
  if (canExitEarly && !userExtendedThisRound && !coverageExtendedThisRound) {
    const reason =
      round === 1
        ? `round 1 converged early (lock=${Math.round(lockRatio * 100)}%, no unresolved points)`
        : `${Math.round(lockRatio * 100)}% of round ${round} turns contained lock phrases`;
    yield {
      type: "content",
      content: `\n> Convergence detected: ${reason}. Ending debate to avoid a redundant confirmation round.\n`,
    };
    return "stop";
  }

  // Budget-exhaustion remedy (B4). At the last planned round with ceiling
  // headroom, two triggers extend the debate:
  //   1. the leader explicitly asked (extendRounds > 0), OR
  //   2. auto-remedy — pinned criteria are still unmet AND progress is being
  //      made (a new criterion was met within the last 2 rounds).
  // "Done = all pinned criteria met"; the ceiling is a leader-managed budget,
  // not a give-up at the initial plan. A stuck criterion (no progress for 2
  // rounds) fails the guard so we don't burn the ceiling chasing it — the
  // closing verdict below then escalates it as stuck. Both the absolute
  // ceiling AND the kind cap still apply (leader can't push an
  // implementation_plan cap of 3 to 4).
  const leaderAskedExtend = typeof evaluation.extendRounds === "number" && evaluation.extendRounds > 0;
  const autoRemedy = leaderAutoRemedyEnabled() && autoRemedyWantsExtend(pinnedUnmet, state.roundsSinceProgress);
  if (
    shouldGrantRoundExtension({
      round,
      maxRounds: state.maxRounds,
      effectiveCeiling,
      leaderAskedExtend,
      autoRemedy,
      roundsSinceProgress: state.roundsSinceProgress,
    }) &&
    !budgetBlocks("round_extension")
  ) {
    const requested = leaderAskedExtend ? Math.max(1, Math.floor(evaluation.extendRounds as number)) : 1;
    const newMax = Math.min(effectiveCeiling, state.maxRounds + requested);
    const grantedExtra = newMax - state.maxRounds;
    if (grantedExtra > 0) {
      const why = leaderAskedExtend
        ? "unresolved points remain"
        : `${pinnedUnmet} pinned criteri${pinnedUnmet === 1 ? "on" : "a"} still unmet`;
      yield {
        type: "content",
        content: `\n> Leader extending debate by ${grantedExtra} round${grantedExtra === 1 ? "" : "s"} (now ${roundOfCeiling(newMax, absoluteMaxRounds())}) — ${why}.\n`,
      };
      state.maxRounds = newMax;
      // Steer the extra round at the open criteria when auto-remedy fired and
      // the leader set no focus of its own.
      if (autoRemedy && !leaderAskedExtend && !state.nextTopic) {
        const openList = spec.successCriteria.filter((_, i) => !aligned[i]).map((c) => shortCriterion(c, 48));
        state.nextTopic = `Close the unmet criteria: ${openList.join("; ")}`;
      }
    }
  }

  // B4 escalation site 2 — the leader wanted to keep going but we're at the
  // last round and auto-remedy couldn't extend (stuck, or the ceiling is
  // reached). Rather than let the loop exit into a diagnostic-only synthesis,
  // ask the user. An "extend" bumps maxRounds so the loop continues; accept/
  // rescope let it exit naturally. `!escalated` already prevents a double-ask
  // if site 1 fired this round.
  if (
    round === state.maxRounds &&
    config.respondToQuestion &&
    leaderEscalationEnabled() &&
    !state.escalated &&
    hasPinned &&
    !evaluation.allCriteriaMet &&
    escalationWanted({
      pinnedUnmet,
      stuck: state.roundsSinceProgress >= 2,
      atCeiling: state.maxRounds >= effectiveCeiling,
    }) &&
    (config.autoAcceptEscalation === true || !budgetBlocks("escalation_extension"))
  ) {
    const openList = spec.successCriteria.filter((_, i) => !aligned[i]).map((c) => shortCriterion(c, 56));
    yield* escalateStop(env, state, state.roundsSinceProgress >= 2, pinnedUnmet, openList);
  }
  return "next";
}

/** The round whose evaluation was unavailable: close it, and on the last round escalate on the last known criteria. */
export async function* closeUnevaluatedRound(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
  evalPhaseId: string,
  evalStart: number,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { spec, config, budgetBlocks } = env;
  const { round, roundRec, roundDirective } = ctx;
  yield phaseDone({
    phaseId: evalPhaseId,
    kind: "evaluation",
    label: `Leader evaluation (round ${round})`,
    startedAt: evalStart,
    detail: "evaluation unavailable — continuing",
  });
  // P5 — eval parse failed: still close the round with a done record so the
  // grouped transcript never shows a round stuck "running". Do NOT set
  // leaderReason here — the "eval-unavailable" DECISION_LABEL already conveys
  // it, and a redundant reason line rendered the message twice on the card
  // (observed session dd34c59c63e9).
  yield roundRec("done", { leaderDecision: "eval-unavailable", directive: roundDirective });
  state.nextTopic = undefined;

  // F2 — final-round eval-unavailable must not silently drop an unmet
  // outcome. The eval failed to parse even after the cross-provider fallback
  // loop, so there is no fresh criteria status; fall back to the last
  // successful round's alignment (lastCriteriaMet), treating an empty history
  // as all-unmet. If this is the last round and we have an interactive
  // channel with criteria still open, consult the user (same B4 escalation)
  // instead of proceeding straight to synthesis. stuck=true: a broken eval
  // gives no progress signal, so the diagnostic frames the criteria as
  // needing evidence/rescope rather than "more debate".
  if (
    round === state.maxRounds &&
    config.respondToQuestion &&
    leaderEscalationEnabled() &&
    !state.escalated &&
    spec.successCriteria.length > 0
  ) {
    const unmetIdx = spec.successCriteria
      .map((_, i) => i)
      .filter((i) => state.lastCriteriaMet[i] !== true && state.lastCriteriaDeferred[i] !== true);
    if (unmetIdx.length > 0 && (config.autoAcceptEscalation === true || !budgetBlocks("escalation_extension"))) {
      const openList = unmetIdx.map((i) => shortCriterion(spec.successCriteria[i], 56));
      yield* escalateStop(env, state, true, unmetIdx.length, openList);
    }
  }
}
