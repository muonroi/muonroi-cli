/**
 * The council debate driver.
 *
 * One job: run a debate's steps in order — setup (createDebateEnv), resume
 * restore, research, openings, the round plan, the round loop and the finalize
 * step — threading one read-only env (layered: DebateEnv -> DebatePanelEnv ->
 * DebateLoopEnv) and one DebateRunState through them. Each step lives in its own
 * module (debate-step-*.ts, debate-round*.ts, debate-grounding-pass.ts); this file
 * also re-exports the debate helpers its callers import from here.
 */
import { setActiveCouncilRun } from "../state/council-steer.js";
import type { StreamChunk } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { getCouncilLanguage } from "../utils/settings.js";
import { addCouncilCallCost, createCouncilBudgetGuard } from "./cost.js";
import { makeToolBudget } from "./debate-budget.js";
import { checkpointMatches, restoreExchangeLogs } from "./debate-checkpoint.js";
import { runDebateRound } from "./debate-round.js";
import { createDebateRunState, type DebateEnv, type DebateLoopEnv, type DebatePanelEnv } from "./debate-run-state.js";
import { runFinalizeStep } from "./debate-step-finalize.js";
import { runOpeningsStep } from "./debate-step-openings.js";
import { runResearchStep } from "./debate-step-research.js";
import { runRoundPlanStep } from "./debate-step-round-plan.js";
import { resolveDebateSummary } from "./debate-summary.js";
import { createPanelLedger } from "./panel-ledger.js";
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
  const env = createDebateEnv(spec, config, llm);
  const { participants, resumeCp, resumed, active, openingFailures, exchangeLogs, archive } = env;
  const state = createDebateRunState();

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

  return yield* runFinalizeStep(loopEnv, state);
}

/** runDebate's setup: resolve the debate's read-only inputs and create its in-place collections. */
function createDebateEnv(spec: ClarifiedSpec, config: CouncilConfig, llm: CouncilLLM): DebateEnv {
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
  return env;
}
