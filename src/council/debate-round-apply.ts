/**
 * Apply one round's leader evaluation.
 *
 * One job: fold a round's evaluation into the debate state — evidence density,
 * the pinned criteria's met / deferred / evidence projections (carried forward
 * when the leader omits one), stance rows, progress tracking — then emit the
 * verdict and the round's done record and carry the leader's next focus.
 */
import type { StreamChunk } from "../types/index.js";
import { buildLeaderVerdict, leaderConductorEnabled } from "./debate-conductor.js";
import { alignCriteriaDeferred, alignCriteriaEvidence, alignCriteriaField } from "./debate-eval.js";
import type { AppliedEvaluation, DebateLoopEnv, DebateRunState, RoundContext } from "./debate-run-state.js";
import { phaseDone } from "./phase-events.js";
import { buildStanceRows } from "./stance.js";
import type { LeaderEvaluation } from "./types.js";

export async function* applyRoundEvaluation(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
  evaluation: LeaderEvaluation,
  evalPhaseId: string,
  evalStart: number,
): AsyncGenerator<StreamChunk, AppliedEvaluation, unknown> {
  const { spec, leaderModelId } = env;
  const { round, roundRec, roundDirective, stanceRoster } = ctx;
  if (typeof evaluation.evidenceDensity === "number") {
    state.lastEvidenceDensity = evaluation.evidenceDensity;
  }
  const metCount = evaluation.criteriaStatus.filter((c) => c.met).length;
  const total = evaluation.criteriaStatus.length;
  // B2/B3: project this round's evaluation onto the PINNED spec criteria
  // (index-aligned, best-effort text match as a fallback) and push it to the
  // rail so the user sees live ✓/○ against the exact outcome they saw — not
  // an opaque "N/M". Only when the spec has real pinned criteria.
  const hasPinned = spec.successCriteria.length > 0;
  // Snapshot the met-set as it stood ENTERING this round, before the
  // assignment below overwrites it. This is the round receipt's delta base.
  const prevRoundMet = state.lastCriteriaMet.slice();
  // C2b — thread THIS round's entering state through as `prior` so a
  // criterion the reply never touches carries forward instead of resetting
  // (see alignCriteriaField). `lastCriteriaMet`/`lastCriteriaDeferred`/
  // `lastCriteriaEvidence` still hold the PRIOR round's values here — the
  // reassignments below happen after these reads. Called through
  // `alignCriteriaField` directly (not the `alignCriteriaMet` wrapper) so
  // `metResult.carried` is available for the round-record's observability
  // field; deferred/evidence share the identical carried set (same
  // pinned/status pair drives the match), so only `metResult.carried` is
  // surfaced downstream.
  const metResult = hasPinned
    ? alignCriteriaField(
        spec.successCriteria,
        evaluation.criteriaStatus,
        (s) => s?.met === true,
        state.lastCriteriaMet.length > 0 ? state.lastCriteriaMet : undefined,
      )
    : undefined;
  const aligned = metResult ? metResult.values : [];
  const carriedCriteria = metResult
    ? metResult.carried.reduce<number[]>((acc, wasCarried, i) => {
        if (wasCarried) acc.push(i);
        return acc;
      }, [])
    : [];
  const alignedDeferred = hasPinned
    ? alignCriteriaDeferred(
        spec.successCriteria,
        evaluation.criteriaStatus,
        state.lastCriteriaDeferred.length > 0 ? state.lastCriteriaDeferred : undefined,
      )
    : [];
  if (hasPinned) state.lastCriteriaDeferred = alignedDeferred;
  // C2b fix — recompute WITHOUT a prior: this is deliberately the same
  // call `alignCriteriaDeferred` made pre-C2b, so `lastRoundOwnDeferred`
  // answers "did this round's own reply grade it deferred" and never
  // inherits an earlier round's carried flag. See the declaration above
  // for why `zeroEngagementCriteria` needs this instead of `alignedDeferred`.
  const thisRoundOwnDeferred = hasPinned ? alignCriteriaDeferred(spec.successCriteria, evaluation.criteriaStatus) : [];
  if (hasPinned) state.lastRoundOwnDeferred = thisRoundOwnDeferred;
  // B1 — carry the leader's stated REASON per criterion into the next round's
  // prompt, so a verdict can be defended or explicitly revised rather than
  // silently re-rolled. C2b: also carries forward an omitted criterion's own
  // prior evidence text (rather than resetting to "") for the same reason.
  if (hasPinned) {
    state.lastCriteriaEvidence = alignCriteriaEvidence(
      spec.successCriteria,
      evaluation.criteriaStatus,
      state.lastCriteriaEvidence.length > 0 ? state.lastCriteriaEvidence : undefined,
    );
  }
  // Count of pinned criteria still open this round AND still movable by more
  // debate — used by both auto-remedy and the interactive escalation
  // boundaries below. Criteria the leader marked `deferred` are excluded on
  // purpose: they are closable only after the debate (code landed, tests run),
  // so counting them here makes the run extend itself against a wall.
  const pinnedUnmet = hasPinned ? aligned.filter((m, i) => !m && !alignedDeferred[i]).length : 0;
  if (hasPinned) {
    // Stance rows are built from the SAME evaluation that produced `aligned`,
    // so the rail's ✓/○ marks and its "who is on which side" sigils can never
    // disagree. buildStanceRows always returns one row per pinned criterion —
    // a criterion the leader skipped arrives all-null ("not argued"), never
    // as silent agreement.
    const stanceRows = buildStanceRows({
      criteria: spec.successCriteria,
      criteriaStatus: evaluation.criteriaStatus,
      roster: stanceRoster,
    });
    state.lastStanceRows = stanceRows;
    yield {
      type: "council_meta" as const,
      councilMeta: { criteriaMet: aligned, stanceRows },
    };
    // B5: feed next round's directive + final unmet-flag.
    //
    // B1 — this stays a REPLACEMENT, deliberately. The obvious fix for the
    // observed regression (a criterion MET in round 2 reading unmet in round
    // 3) is an OR-accumulation ratchet here: `aligned[i] || lastCriteriaMet[i]`.
    // Rejected. A ratchet makes a genuine regression inexpressible — once a
    // criterion latched true, a panelist demolishing it in a later round could
    // never be recorded, and the run would report criteria met that the debate
    // had since disproved. That is a worse failure than the one being fixed,
    // and it would hide it: the leader would keep mis-grading and the ratchet
    // would paper over the symptom. The regression is fixed at its cause
    // instead — the judge now sees its own prior verdict and the evidence that
    // produced it (B1 + B2), and is instructed that reversing MET requires
    // naming what un-did it. Regression stays possible; it just has to be
    // argued.
    state.lastCriteriaMet = aligned;
    // B4: track progress against the PINNED criteria. A round that meets a new
    // criterion resets the stuck counter; a round that meets nothing new
    // increments it. Auto-remedy reads these to decide extend-vs-give-up.
    const pinnedMetNow = aligned.filter(Boolean).length;
    if (pinnedMetNow > state.bestCriteriaMetCount) {
      state.bestCriteriaMetCount = pinnedMetNow;
      state.roundsSinceProgress = 0;
    } else {
      state.roundsSinceProgress++;
    }
  }
  yield phaseDone({
    phaseId: evalPhaseId,
    kind: "evaluation",
    label: `Leader evaluation (round ${round})`,
    startedAt: evalStart,
    detail: `${metCount}/${total} criteria met · ${evaluation.reason.slice(0, 80)}`,
  });
  // B5: post-round VERDICT. With pinned criteria + conductor on, list each
  // criterion's ✓/○ and the focus handed to the next round; otherwise fall
  // back to the plain one-line eval (pre-B5 behavior).
  const verdictText =
    leaderConductorEnabled() && hasPinned
      ? buildLeaderVerdict(spec.successCriteria, aligned, evaluation.reason, evaluation.nextRoundFocus)
      : `${metCount}/${total} criteria met — ${evaluation.reason}`;
  yield {
    type: "council_message" as const,
    councilMessage: {
      kind: "leader" as const,
      phase: leaderConductorEnabled() && hasPinned ? ("verdict" as const) : undefined,
      speaker: { role: "Leader", model: leaderModelId },
      round,
      text: verdictText,
      // Spans every evaluateDebate attempt including fallback models, so a
      // leader that ate the round is attributable rather than hidden inside
      // the `debate_complete` aggregate.
      durationMs: Date.now() - evalStart,
    },
  };

  // P5 — guaranteed done record for this round. Decision reflects the
  // LEADER's intent (extend / continue / stop); a later code-side convergence
  // override that stops the loop is a separate mechanism and doesn't rewrite
  // the leader's stated call. Carry the leader's nextRoundFocus to the next
  // round's topic.
  const leaderDecision =
    typeof evaluation.extendRounds === "number" && evaluation.extendRounds > 0
      ? ("extend" as const)
      : evaluation.shouldContinue
        ? ("continue" as const)
        : ("stop" as const);
  yield roundRec("done", {
    criteriaMet: metCount,
    criteriaTotal: total,
    leaderReason: evaluation.reason,
    leaderDecision,
    nextRoundFocus: evaluation.nextRoundFocus,
    directive: roundDirective,
    // Receipt inputs, frozen at grading time. `prevRoundMet` is captured
    // BEFORE `lastCriteriaMet` was overwritten above, so the delta reflects
    // what THIS round moved rather than the running total.
    stanceRows: state.lastStanceRows.length > 0 ? state.lastStanceRows : undefined,
    prevCriteriaMet: prevRoundMet.length > 0 ? prevRoundMet : undefined,
    // C2b — which pinned criteria (by index) this round's evaluation did
    // NOT address, so their status above was carried rather than judged.
    carriedCriteria: carriedCriteria.length > 0 ? carriedCriteria : undefined,
  });
  state.nextTopic = evaluation.nextRoundFocus;
  return { hasPinned, aligned, alignedDeferred, pinnedUnmet };
}
