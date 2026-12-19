import {
  clearCouncilSteer,
  drainCouncilSteer,
  formatSteerBlock,
  setActiveCouncilRun,
  shouldCouncilConverge,
} from "../state/council-steer.js";
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { getCouncilLanguage } from "../utils/settings.js";
import { addCouncilCallCost, createCouncilBudgetGuard } from "./cost.js";
import { makeToolBudget } from "./debate-budget.js";
import {
  buildDebateCheckpoint,
  checkpointMatches,
  deleteDebateCheckpoint,
  restoreExchangeLogs,
  writeDebateCheckpoint,
} from "./debate-checkpoint.js";
import {
  buildLeaderDirective,
  computeEvidenceDensity,
  countCitations,
  countUnverified,
  diagnoseUnmetRemedy,
  leaderConductorEnabled,
  shortCriterion,
  zeroEngagementCriteria,
} from "./debate-conductor.js";
import { runGroundingVerifyPass } from "./debate-grounding-pass.js";
import { applyRoundEvaluation } from "./debate-round-apply.js";
import { closeUnevaluatedRound, decideAfterEvaluation } from "./debate-round-decide.js";
import { runLeaderEvaluation } from "./debate-round-evaluate.js";
import { runPairExchanges } from "./debate-round-exchange.js";
import { processRoundResults } from "./debate-round-results.js";
import {
  createDebateRunState,
  type DebateEnv,
  type DebateLoopEnv,
  type DebatePanelEnv,
  type DebateRunState,
  type RoundContext,
} from "./debate-run-state.js";
import { runOpeningsStep } from "./debate-step-openings.js";
import { runResearchStep } from "./debate-step-research.js";
import { runRoundPlanStep } from "./debate-step-round-plan.js";
import { resolveDebateSummary } from "./debate-summary.js";
import { pickCouncilTaskModel } from "./leader.js";
import { tracedGenerate } from "./llm.js";
import { createPanelLedger } from "./panel-ledger.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import { buildRoundSummaryPrompt } from "./prompts.js";
import type {
  ClarifiedSpec,
  CouncilBudgetGuard,
  CouncilConfig,
  CouncilLLM,
  CouncilParticipant,
  DebateState,
  IsolatedTaskRunner,
} from "./types.js";

export { resolveDebateRoundBudget, shouldGrantRoundExtension } from "./debate-budget.js";
export { MAX_OPENING_ATTEMPTS, pickResearchWebModel, researchWithFallback } from "./debate-calls.js";
export {
  autoRemedyWantsExtend,
  buildEscalationOptions,
  buildLeaderDirective,
  buildLeaderVerdict,
  computeEvidenceDensity,
  countCitations,
  coverageExtensionEnabled,
  diagnoseUnmetRemedy,
  escalationWanted,
  formatSpeakerRoster,
  groundingVerifyEnabled,
  leaderAutoRemedyEnabled,
  leaderConductorEnabled,
  leaderEscalationEnabled,
  runEscalationPrompt,
  runGroundingVerify,
  shortCriterion,
  zeroEngagementCriteria,
} from "./debate-conductor.js";
export {
  alignCriteriaDeferred,
  alignCriteriaEvidence,
  alignCriteriaMet,
  buildPriorVerdicts,
  evaluateResearchNeed,
  extractEvalJson,
} from "./debate-eval.js";
export { buildLeaderEvidenceBundle } from "./debate-transcript.js";

export async function* runDebate(
  spec: ClarifiedSpec,
  config: CouncilConfig,
  llm: CouncilLLM,
): AsyncGenerator<StreamChunk, DebateState, unknown> {
  const { leaderModelId, participants, conversationContext, signal, debatePlan } = config;
  // C — resume from a prior per-round checkpoint when it matches this debate
  // (same problem statement + panel). On a match we skip research + openings and
  // the already-completed rounds, restoring the accumulated transcript. On any
  // mismatch (spec changed, panel re-resolved) we run fresh and let the stale
  // checkpoint be overwritten by the first new round.
  const resumeCp =
    config.resumeCheckpoint &&
    checkpointMatches(
      config.resumeCheckpoint,
      spec.problemStatement,
      participants.map((p) => p.model),
    )
      ? config.resumeCheckpoint
      : undefined;
  const resumed = resumeCp !== undefined;
  // Cross-provider fallback pool for debateWithRetry: leader + every
  // participant model, deduped. When a speaker's model fails both same-model
  // attempts, debateWithRetry retries once on the first pooled model whose
  // provider differs, so an overloaded provider (opencode-go) can't silently
  // drop a voice from the debate.
  const fallbackPool = Array.from(new Set([leaderModelId, ...participants.map((p) => p.model)]));
  // Correlation id for the observe-only council-turn-length telemetry (groups
  // per-turn length samples by run). sessionId in production; a stable literal
  // for direct callers/tests that omit runId.
  const turnCorrelationId = config.runId ?? "council";
  const researchSkipOverride = config.researchSkipOverride === true;
  const leaderNeedsResearch = config.leaderNeedsResearch;
  // HINT only — "is there local source to prefer?". The research MODE is
  // resolved per research call by decideInternetFirst, against the accurate,
  // blocklist-aware web tier pickResearchWebModel reports there. See
  // research-mode.ts for why neither signal decides this alone.
  const repoIsEmpty = config.repoIsEmpty === true;
  const externalTopic = config.externalTopic === true;
  const costAware = config.costAware === true;
  // FC3 — per-council cost budget. From the caller when it owns the council's whole
  // spend (runCouncil counts the pre-debate calls too), else from the stats the
  // llm bills into, measured from here. Only OPTIONAL work consults it: a spent
  // budget declines to START more, never aborts a call, and never touches
  // synthesis. The decline is recorded on the guard (`state.budgetStop`) and is
  // not a degraded step.
  const budget: CouncilBudgetGuard | undefined =
    config.budget ?? (llm.councilStats ? createCouncilBudgetGuard(llm.councilStats) : undefined);
  const budgetBlocks = (what: string): boolean => {
    if (!budget?.exceeded()) return false;
    budget.skip(what);
    return true;
  };
  // FC3 — isolated sub-agent work (research, grounding-verify) runs outside this council's own
  // LLM, so its spend never reaches `stats.cost` by itself. The sub-agent runner already
  // recorded its usage to the session; the result carries those same figures, which are added to
  // the council's cost (and so seen by the budget guard) WITHOUT recording them a second time.
  const costStats = llm.councilStats;
  const isolatedTask: IsolatedTaskRunner | undefined =
    config.runIsolatedTask && costStats
      ? async (request) => {
          const result = await config.runIsolatedTask!(request);
          if (result.usage) {
            try {
              addCouncilCallCost(
                costStats,
                request.description.startsWith("Council grounding-verify") ? "grounding_verify" : "research_isolated",
                result.usage.modelId,
                result.usage,
              );
            } catch (err) {
              logger.error("orchestrator", "[council.cost] isolated task cost accumulation failed", {
                description: request.description,
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }
          return result;
        }
      : config.runIsolatedTask;
  // Feature B — resolved council debate language. The chosen language IS the
  // debate language (no translate-back pass). "auto" (default) follows the
  // user's brief; "english" is the historical behavior; any other value pins
  // the debate prose to that locale. Threaded into every debate/eval/summary
  // prompt below. config.debateLanguage lets a caller/test override the setting.
  const debateLanguage = config.debateLanguage ?? getCouncilLanguage();
  const active: CouncilParticipant[] = [];
  const openingFailures: Array<{ model: string; role: string; error: string }> = [];
  const exchangeLogs: Map<string, string[]> = new Map();
  const archive: import("./types.js").DebateArchiveEntry[] = [];
  const state = createDebateRunState();
  const citationCwd = config.cwd ?? process.cwd();
  // Per-session circuit breaker for verification tools. Models that return
  // empty completions twice in a row while tools were enabled get bumped to
  // tool-free for the remainder of this council run.
  const toolBudget = makeToolBudget();
  // Track which models we've already announced as tool-disabled so we don't
  // emit the same "circuit breaker tripped" message every round.
  const announcedDisabled = new Set<string>();
  const env: DebateEnv = {
    spec,
    config,
    llm,
    leaderModelId,
    participants,
    conversationContext,
    signal,
    debatePlan,
    resumeCp,
    resumed,
    fallbackPool,
    turnCorrelationId,
    researchSkipOverride,
    leaderNeedsResearch,
    repoIsEmpty,
    externalTopic,
    costAware,
    budget,
    budgetBlocks,
    isolatedTask,
    debateLanguage,
    active,
    openingFailures,
    exchangeLogs,
    archive,
    citationCwd,
    toolBudget,
    announcedDisabled,
  };

  // C — restore accumulated state before any phase runs when resuming.
  if (resumeCp) {
    for (const p of resumeCp.active) active.push(p);
    for (const [k, v] of restoreExchangeLogs(resumeCp)) exchangeLogs.set(k, v);
    for (const a of resumeCp.archive) archive.push(a);
    state.runningSummary = resumeCp.runningSummary;
    state.researchFindings = resumeCp.researchFindings;
    yield {
      type: "content",
      content: `\n> Resuming debate from round ${resumeCp.roundCount + 1} — restored ${resumeCp.roundCount} completed round(s), ${active.length} participant(s), skipping research + opening statements.\n`,
    };
  }

  // Sprint-2 item 3 — prefetch per-stance recall NOW so the research phase below
  // shadows its latency instead of the opening block paying it cold. The recall
  // needs only roles + problemStatement (both already known), not research
  // findings, so firing it here is safe. Skipped on resume (openings are skipped);
  // never throws (makeStanceRecall's contract, plus the defensive .catch). Awaited
  // in the opening block. A null result leaves every opening unseeded.
  const stanceRecallPromise: Promise<Map<string, string> | null> | null =
    !resumed && config.stanceRecall
      ? config
          .stanceRecall(Array.from(new Set(participants.map((p) => p.role))), spec.problemStatement)
          .catch(() => null)
      : null;

  const enrichedContext = yield* runResearchStep(env, state);

  // Per-speaker turns + real spend for the rail's panel block. Accumulated from
  // each turn's usage callback (debateWithRetry, leader evaluations) — the only
  // places role and billing are both in scope. Declared at the FUNCTION body
  // scope (indent 2), NOT inside `if (!resumed)`: the opening closures capture
  // it, and on resume the rounds + synthesis still need it. MUST be initialized
  // before `openingPromises` builds its closures — the opening usage callback
  // fires during that map's execution, so a later `const panelLedger` triggered
  // a TDZ "Cannot access 'panelLedger' before initialization" that aborted every
  // council run (no panelist produced an opening statement).
  const panelLedger = createPanelLedger({ sessionId: config.runId });
  const panelEnv: DebatePanelEnv = { ...env, enrichedContext, panelLedger };

  yield* runOpeningsStep(panelEnv, stanceRecallPromise);

  if (active.length < 2) {
    yield {
      type: "content",
      content:
        active.length === 0
          ? "\nNo panelist produced an opening statement — there is nothing to debate.\n"
          : "\nNot enough successful openings for discussion.\n",
    };
    // Even a single-opening debate is worth persisting (F9) — a deterministic
    // synthesis of whatever position survived beats an empty research artifact.
    // ZERO openings is a different case: the caller aborts instead of asking the
    // leader to invent a verdict from the brief (session e74e820c6417).
    return {
      spec,
      exchangeLogs,
      runningSummary: resolveDebateSummary({ runningSummary: "", active, archive }),
      roundCount: 0,
      researchFindings: state.researchFindings,
      active,
      archive,
      openingFailures,
    };
  }

  const { effectiveCeiling, perRoundFocus, effectivePlannedRounds } = yield* runRoundPlanStep(env, state);

  // Pairs that fail twice in a row are dropped from subsequent rounds so the
  // remaining participants don't keep retrying a broken model and inflating
  // the persistent transcript with failure noise.
  const consecutivePairFailures = new Map<string, number>();
  const droppedPairKeys = new Set<string>();
  // S5 — announce this run as the one accepting steering. The UI has no other
  // way to learn the key: /council uses the session id, /ideal's loop-driver
  // passes its own run id.
  setActiveCouncilRun(config.runId);
  // Wall clock for the post-debate run receipt. Stamped here rather than at the
  // council entrypoint so it measures the DEBATE, not the clarify interview the
  // user was answering (which can idle for minutes on a human).
  const debateStartedAt = Date.now();
  const loopEnv: DebateLoopEnv = {
    ...panelEnv,
    effectiveCeiling,
    perRoundFocus,
    effectivePlannedRounds,
    consecutivePairFailures,
    droppedPairKeys,
    debateStartedAt,
  };

  // C — restore round-loop continuity from the checkpoint. `maxRounds` takes the
  // checkpointed budget (which may have been extended past the plan). The within-
  // run heuristics that reset safely (droppedPairKeys, consecutiveRoundFailures,
  // consecutivePairFailures, escalated) are intentionally NOT restored — a fresh
  // start for them at most re-tries a previously-dropped pair, never corrupts
  // state. The loop start is derived below from `roundCount`.
  if (resumeCp) {
    state.roundCount = resumeCp.roundCount;
    state.maxRounds = Math.max(state.maxRounds, resumeCp.maxRounds);
    state.lastCriteriaMet = [...resumeCp.lastCriteriaMet];
    state.bestCriteriaMetCount = resumeCp.bestCriteriaMetCount;
    state.roundsSinceProgress = resumeCp.roundsSinceProgress;
    state.nextTopic = resumeCp.nextTopic;
  }

  // C — on resume, `roundCount` was seeded to the last completed round so the
  // loop continues at roundCount+1; a fresh run starts at 1 (roundCount=0).
  for (let round = state.roundCount + 1; round <= state.maxRounds; round++) {
    if ((yield* runDebateRound(loopEnv, state, round)) === "stop") break;
  }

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

/**
 * One debate round: entry checks, pairing, directive, exchanges, results, leader
 * evaluation and its consequences, the inter-round summary and the checkpoint.
 * Returns "stop" where the round loop used to `break`.
 */
async function* runDebateRound(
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
    state: "running" | "done",
    patch: Partial<import("../types/index.js").CouncilRoundRecord> = {},
  ): StreamChunk => ({
    type: "council_round" as const,
    councilRound: {
      round,
      state,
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
