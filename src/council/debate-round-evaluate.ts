/**
 * One debate round's leader evaluation.
 *
 * One job: get the leader's verdict on a round — run the grounding pass first
 * when it is due, refresh the panel ledger, build the judging bundle (condensed
 * state + widest verbatim tail, falling back to the 8-chunk tail) and the
 * leader's prior verdicts, evaluate, retry on each healthy fallback model, and
 * report a failed evaluation as degraded or recovered.
 */
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { buildPriorVerdicts, evaluateDebate } from "./debate-eval.js";
import { runGroundingVerifyPass } from "./debate-grounding-pass.js";
import type { DebateLoopEnv, DebateRunState, RoundContext, RoundEvaluation } from "./debate-run-state.js";
import { buildLeaderEvidenceBundle } from "./debate-transcript.js";
import { reportDegraded } from "./degraded.js";
import { pickCouncilTaskModel } from "./leader.js";
import { LEADER_LEDGER_ROLE } from "./panel-ledger.js";
import { phaseStart } from "./phase-events.js";

export async function* runLeaderEvaluation(
  env: DebateLoopEnv,
  state: DebateRunState,
  ctx: RoundContext,
): AsyncGenerator<StreamChunk, RoundEvaluation, unknown> {
  const { spec, config, llm, leaderModelId, fallbackPool, costAware, debateLanguage, exchangeLogs, panelLedger } = env;
  const { round, roundItemFocus, stanceRoster } = ctx;
  // S1c (fix round 1, I1) — verify the debate's load-bearing claims BEFORE
  // the evaluation that can stop the debate. Any round's evaluation may stop
  // it (the eval prompt biases toward stopping early), so the pass runs before
  // the first evaluation whose trigger conditions hold (weak density, bridge
  // wired, flag on, in-repo topic), at most once per debate; that evaluation
  // and every later one get the rows. A debate whose density only turns weak
  // after its last evaluation still runs the pass after the loop (synthesis).
  yield* runGroundingVerifyPass(env, state, round);

  // ── Leader evaluation (replaces self-evaluated convergence) ──────────────
  const evalPhaseId = `phase:evaluation-${round}`;
  const evalStart = Date.now();
  yield phaseStart({
    phaseId: evalPhaseId,
    kind: "evaluation",
    label: `Leader evaluation (round ${round})`,
  });
  // Panel ledger refresh — emitted every round (not gated on pinned criteria,
  // unlike the stance rows below) so the rail can answer "which panelist is
  // this run paying for" even on a debate with no success criteria.
  if (panelLedger.hasEntries()) {
    yield { type: "council_meta" as const, councilMeta: { panelLedger: panelLedger.snapshot() } };
  }
  const flatExchanges = [...exchangeLogs.values()].flat();
  // A local copy on purpose: nothing in this step writes runningSummary (only the inter-round
  // summary, finalize and resume restore do), and the shorthand below is pinned by
  // leader-judging-context.test.ts. Read state.runningSummary if this step ever writes it.
  const { runningSummary } = state;
  // B2 — the judge gets the condensed state of the debate PLUS the widest
  // verbatim tail that fits the budget, not just the last 8 chunks. Fail open:
  // any fault here degrades to exactly today's bundle rather than failing the
  // round (a lost evaluation costs the whole round's outcome).
  let allExchangeText: string;
  try {
    allExchangeText = buildLeaderEvidenceBundle({ exchanges: flatExchanges, runningSummary });
  } catch (err) {
    // logger, not console.error: in TUI mode console output goes nowhere a
    // user or a later investigation can read, and this is exactly the line
    // someone will look for when a round grades oddly. logger writes
    // synchronously to ~/.muonroi-cli/debug.log.
    logger.error(
      "orchestrator",
      `[council] leader evidence bundle failed on round ${round}, falling back to the 8-chunk tail: ${(err as Error)?.message}`,
      { round, error: err, stack: (err as Error)?.stack?.split("\n").slice(0, 3) },
    );
    allExchangeText = flatExchanges.slice(-8).join("\n\n");
  }
  // B1 — the leader's OWN verdict entering this round, read BEFORE the
  // assignment below overwrites it. Empty on round 1 (and whenever no criteria
  // are pinned), which renders nothing.
  const priorVerdicts = buildPriorVerdicts(
    spec.successCriteria,
    state.lastCriteriaMet,
    state.lastCriteriaDeferred,
    state.lastCriteriaEvidence,
  );
  // F3 — the leader's own evaluation failure, if any (reported once the
  // fallback loop below has run, so the entry says whether it recovered).
  let leaderEvalFailed = false;
  let leaderEvalFailure: unknown;
  let evaluation = yield* evaluateDebate(
    spec,
    allExchangeText,
    round,
    leaderModelId,
    llm,
    costAware,
    undefined,
    debateLanguage,
    stanceRoster,
    (usage, modelUsed) => panelLedger.recordUsage(LEADER_LEDGER_ROLE, modelUsed, usage, `evaluate r${round}`),
    priorVerdicts,
    roundItemFocus?.text,
    (err) => {
      leaderEvalFailed = true;
      leaderEvalFailure = err;
    },
    state.verifiedEvidence,
    round >= state.maxRounds,
  );
  panelLedger.recordTurn(LEADER_LEDGER_ROLE, leaderModelId);
  // Eval robustness: the leader's cost-tier eval model can be on a flaky proxy
  // (Console Go glm/kimi → "Upstream request failed") while panel models on
  // other providers stay healthy. Rather than surface "evaluation unavailable"
  // and lose the round outcome, retry the eval on each healthy model in the
  // fallback pool before giving up. Bounded (pool is small) and only runs on the
  // failure path, so successful evals pay nothing.
  if (!evaluation) {
    // Which model the primary eval already tried (skip re-hitting it). Defensive
    // against a partially-mocked leader module in tests — if we can't resolve
    // it, skip the fallback loop rather than throw.
    let firstTried: string | null = null;
    try {
      firstTried = pickCouncilTaskModel("evaluate_round", leaderModelId, costAware);
    } catch (err) {
      logger.warn("orchestrator", "[council] eval fallback skipped: evaluate_round model unresolvable", {
        round,
        leaderModelId,
        error: describeError(err).message,
      });
      firstTried = null;
    }
    if (firstTried) {
      for (const fallbackModel of fallbackPool) {
        if (fallbackModel === firstTried) continue;
        // Fix 2 — skip a candidate that already failed non-retryably
        // (401/403 + SDK isRetryable:false) earlier in this session rather
        // than repeat the identical rejected eval call.
        if (llm.isModelBlocked?.(fallbackModel)) continue;
        evaluation = yield* evaluateDebate(
          spec,
          allExchangeText,
          round,
          leaderModelId,
          llm,
          costAware,
          fallbackModel,
          debateLanguage,
          stanceRoster,
          (usage, modelUsed) => panelLedger.recordUsage(LEADER_LEDGER_ROLE, modelUsed, usage, `evaluate r${round}`),
          priorVerdicts,
          roundItemFocus?.text,
          undefined,
          state.verifiedEvidence,
          round >= state.maxRounds,
        );
        if (evaluation) break;
      }
    }
  }
  if (leaderEvalFailed) {
    const { message } = describeError(leaderEvalFailure);
    reportDegraded(
      config.onDegraded,
      "evaluate",
      new Error(
        `round ${round}: ${message}${evaluation ? " (recovered on a fallback model)" : " (evaluation unavailable)"}`,
      ),
      // Another panel model graded the round → recovered; nobody did → degraded.
      evaluation ? "recovered" : "degraded",
    );
  }
  return { evaluation, evalPhaseId, evalStart };
}
