/**
 * One debate round, start to finish.
 *
 * One job: run a single round in order — the entry checks (user cancel, user
 * converge, extra-round budget), pairing (skipping dropped pairs), the round
 * record and the leader's directive, then the steps (exchange, results,
 * evaluation, apply + decide or the unevaluated close), the inter-round summary
 * and the per-round checkpoint. Returns "stop" when the debate should end.
 */
import { drainCouncilSteer, formatSteerBlock, shouldCouncilConverge } from "../state/council-steer.js";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { buildDebateCheckpoint, writeDebateCheckpoint } from "./debate-checkpoint.js";
import { buildLeaderDirective, leaderConductorEnabled } from "./debate-conductor.js";
import { applyRoundEvaluation } from "./debate-round-apply.js";
import { closeUnevaluatedRound, decideAfterEvaluation } from "./debate-round-decide.js";
import { runLeaderEvaluation } from "./debate-round-evaluate.js";
import { runPairExchanges } from "./debate-round-exchange.js";
import { processRoundResults } from "./debate-round-results.js";
import type { DebateLoopEnv, DebateRunState, RoundContext } from "./debate-run-state.js";
import { pickCouncilTaskModel } from "./leader.js";
import { tracedGenerate } from "./llm.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import { buildRoundSummaryPrompt } from "./prompts.js";
import type { CouncilParticipant } from "./types.js";

/**
 * One debate round: entry checks, pairing, directive, exchanges, results, leader
 * evaluation and its consequences, the inter-round summary and the checkpoint.
 * Returns "stop" where the round loop used to `break`.
 */
export async function* runDebateRound(
  env: DebateLoopEnv,
  state: DebateRunState,
  round: number,
): AsyncGenerator<StreamChunk, "stop" | "next", unknown> {
  const {
    spec,
    config,
    llm,
    leaderModelId,
    signal,
    costAware,
    budgetBlocks,
    debateLanguage,
    active,
    exchangeLogs,
    archive,
    perRoundFocus,
    effectivePlannedRounds,
    droppedPairKeys,
  } = env;
  // User cancelled mid-debate — stop before spending another round of
  // parallel pair LLM calls. The caller (runCouncil) re-checks the signal at
  // its next phase boundary and skips synthesis too.
  if (signal?.aborted) {
    yield { type: "content", content: `\n> Debate cancelled by user.\n` };
    return "stop";
  }
  // S5 — "force convergence now". Checked BEFORE a round starts, never during
  // one: the round that was already running is allowed to finish and be
  // graded, so converging costs nothing that was mid-flight and discards
  // nothing that was paid for. `roundCount` already reflects the last
  // COMPLETED round, so synthesis sees the real total.
  if (round > 1 && shouldCouncilConverge(config.runId)) {
    yield {
      type: "content",
      content: `\n> Converging at your request — skipping the remaining rounds and going straight to synthesis.\n`,
    };
    return "stop";
  }
  // FC3 — a round past the planned ones is optional work; with the budget spent
  // none starts, whichever path granted it (leader, coverage, auto-remedy, user).
  if (round > effectivePlannedRounds && budgetBlocks("extra_round")) return "stop";
  state.roundCount = round;
  const p2Start = Date.now();
  const roundPhaseId = `phase:round-${round}`;
  yield phaseStart({
    phaseId: roundPhaseId,
    kind: "round",
    label: `Discussion round ${round}`,
  });

  // Canonicalize key by sorting roles so symmetric pairs (A↔B and B↔A)
  // collapse to a single entry. With only 2 active participants the ring
  // topology would otherwise emit both (i=0,i=1) and run the same logical
  // pair twice, producing duplicate "X → Y" turns in every round.
  const pairs: Array<{ a: CouncilParticipant; b: CouncilParticipant; key: string }> = [];
  const seenPairKeys = new Set<string>();
  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    const b = active[(i + 1) % active.length];
    const [r1, r2] = [a.role, b.role].sort();
    const key = `${r1}<>${r2}`;
    if (seenPairKeys.has(key)) continue;
    seenPairKeys.add(key);
    if (droppedPairKeys.has(key)) continue;
    if (!exchangeLogs.has(key)) exchangeLogs.set(key, []);
    pairs.push({ a, b, key });
  }
  if (pairs.length === 0) {
    yield {
      type: "content",
      content: `\n> All debate pairs disabled by circuit breaker — ending debate at round ${round - 1}.\n`,
    };
    state.roundCount = round - 1;
    return "stop";
  }

  // P5 — round lifecycle for the grouped transcript. `roundRec` closes over
  // this round's participants/pairCount/emergent/topic; a running record now,
  // a guaranteed done record on every exit below.
  // Surface the task-adaptive persona (or model id), never the internal
  // implement/verify/research cost-tier slot — that slot is a routing detail
  // that misleads on analysis/decision topics (observed session dd34c59c63e9:
  // an "evaluation" debate showed a bogus "implement" member).
  const roundParticipants = active.map((p) => p.stance?.name ?? p.model);
  // Stance-matrix column keys. Deliberately `stance?.name ?? role` — the SAME
  // expression the per-turn `speaker.role` uses (see the exchange emit below),
  // NOT roundParticipants' `?? model` fallback. The rail resolves its palette
  // slot + sigil by that key, so any divergence would paint a matrix column in
  // a different color from the speaker bar it refers to.
  const stanceRoster = active.map((p) => p.stance?.name ?? p.role);
  const roundEmergent = round > effectivePlannedRounds;
  const roundTopic = state.nextTopic;
  // C2 — this round's item scoping, when the debate was scoped
  // (CouncilConfig.perRoundFocus). undefined once every entry has already
  // been argued (e.g. the leader extended past the scoped rounds) — those
  // rounds fall back to arguing the whole plan, same as an unscoped debate.
  const roundItemFocus = perRoundFocus[round - 1];
  const roundRec = (
    recState: "running" | "done",
    patch: Partial<import("../types/index.js").CouncilRoundRecord> = {},
  ): StreamChunk => ({
    type: "council_round" as const,
    councilRound: {
      round,
      state: recState,
      topic: roundTopic,
      itemId: roundItemFocus?.id,
      participants: roundParticipants,
      pairCount: pairs.length,
      // Each surviving pair exchanges twice (a→b, then b→a), so this is the
      // turn denominator the rail's progress bar needs. Computed here because
      // `pairs` has already dropped circuit-broken pairs — a count derived
      // downstream from the participant list would over-promise.
      turnsExpected: pairs.length * 2,
      emergent: roundEmergent,
      ...patch,
    },
  });
  yield roundRec("running");

  // B5 — pre-round leader DIRECTIVE. Before the exchanges run, the leader
  // states this round's goal and which pinned criteria are still unmet, so it
  // visibly conducts each round instead of only grading afterwards. Gated on
  // pinned criteria (nothing to steer toward otherwise) + the conductor flag.
  // Captured in `roundDirective` so it also lands on the round record's
  // `directive` field below — durable in the conclusion card, not only the
  // ephemeral live bubble a user misses if they look away mid-debate.
  //
  // S5 — user steering applies HERE, at the round boundary, never mid-turn.
  // Drained (not peeked) so one nudge shapes one round instead of dominating
  // the rest of the debate. Emitted even when the conductor is off, because a
  // human instruction that silently evaporated would be worse than a directive
  // that carries nothing else.
  const steerNow = drainCouncilSteer(config.runId);
  const steerBlock = formatSteerBlock(steerNow);
  let roundDirective: string | undefined;
  // The leader half, kept apart from `roundDirective` (which is the display /
  // round-record composition of human steer + leader directive). Speakers must
  // receive the two LABELLED SEPARATELY, so the round prompt takes them as two
  // fields rather than one blob — a human instruction and the leader conducting
  // are different kinds of authority and must not read as one voice.
  let leaderDirectiveBlock = "";
  if (steerBlock || (leaderConductorEnabled() && spec.successCriteria.length > 0)) {
    const base =
      leaderConductorEnabled() && spec.successCriteria.length > 0
        ? buildLeaderDirective(round, spec.successCriteria, state.lastCriteriaMet, roundTopic)
        : "";
    leaderDirectiveBlock = base;
    roundDirective = [steerBlock, base].filter(Boolean).join("\n\n");
    yield {
      type: "council_message" as const,
      councilMessage: {
        kind: "leader" as const,
        phase: "directive" as const,
        speaker: { role: "Leader", model: leaderModelId },
        round,
        text: roundDirective,
      },
    };
  }

  const ctx: RoundContext = {
    round,
    roundRec,
    roundTopic,
    roundItemFocus,
    pairs,
    steerBlock,
    leaderDirectiveBlock,
    roundDirective,
    stanceRoster,
    roundPhaseId,
    p2Start,
  };
  const pairResults = yield* runPairExchanges(env, state, ctx);

  if ((yield* processRoundResults(env, state, ctx, pairResults)) === "stop") return "stop";

  const { evaluation, evalPhaseId, evalStart } = yield* runLeaderEvaluation(env, state, ctx);

  if (evaluation) {
    const applied = yield* applyRoundEvaluation(env, state, ctx, evaluation, evalPhaseId, evalStart);

    if ((yield* decideAfterEvaluation(env, state, ctx, evaluation, applied, pairResults)) === "stop") return "stop";
  } else {
    yield* closeUnevaluatedRound(env, state, ctx, evalPhaseId, evalStart);
  }

  // Generate inter-round summary
  if (round < state.maxRounds) {
    const sumPhaseId = `phase:summary-${round}`;
    const sumStart = Date.now();
    yield phaseStart({
      phaseId: sumPhaseId,
      kind: "summary",
      label: `Round ${round} summary`,
    });
    try {
      const allEx = [...exchangeLogs.values()].flat().slice(-6).join("\n\n");
      const { system, prompt } = buildRoundSummaryPrompt(allEx, spec.problemStatement, round, debateLanguage, spec);
      // Round summary is mechanical condensation — drop to "fast" tier on the leader's
      // provider when cost-aware. Fall back to the first participant's model otherwise
      // (matches the pre-cost-aware behavior).
      const summaryModel = pickCouncilTaskModel("round_summary", leaderModelId, costAware);
      state.runningSummary = yield* tracedGenerate(llm, {
        phase: "summary",
        label: `Summarizing round ${round}`,
        modelId: costAware ? summaryModel : active[0].model,
        system,
        prompt,
        maxTokens: 512,
      });
      const headline = state.runningSummary
        .split("\n")
        .filter((l) => l.trim())
        .slice(0, 1)
        .join(" ")
        .slice(0, 100);
      yield phaseDone({
        phaseId: sumPhaseId,
        kind: "summary",
        label: `Round ${round} summary`,
        startedAt: sumStart,
        detail: headline,
      });
    } catch (err) {
      // Mechanical condensation (not a leader decision): the prior summary is kept.
      logger.warn("orchestrator", `[council] round ${round} summary failed, skipped`, {
        round,
        error: describeError(err).message,
      });
      yield phaseDone({
        phaseId: sumPhaseId,
        kind: "summary",
        label: `Round ${round} summary`,
        startedAt: sumStart,
        detail: "skipped",
      });
    }
  }

  // C — snapshot the fully-completed round (transcript + summary persisted) so
  // a break before synthesis resumes from round+1 instead of round 1. roundCount
  // was set to `round` at the top of this iteration. Non-fatal on write failure.
  if (config.checkpointDir) {
    await writeDebateCheckpoint(
      config.checkpointDir,
      buildDebateCheckpoint({
        problemStatement: spec.problemStatement,
        roundCount: state.roundCount,
        maxRounds: state.maxRounds,
        exchangeLogs,
        runningSummary: state.runningSummary,
        researchFindings: state.researchFindings,
        active,
        archive,
        lastCriteriaMet: state.lastCriteriaMet,
        bestCriteriaMetCount: state.bestCriteriaMetCount,
        roundsSinceProgress: state.roundsSinceProgress,
        nextTopic: state.nextTopic,
        savedAt: new Date().toISOString(),
      }),
    );
  }
  return "next";
}
