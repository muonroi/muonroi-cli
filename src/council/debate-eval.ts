import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { buildCouncilSharedParts, contextBeyondBrief, joinCouncilSystem } from "./council-brief.js";
import { computeEvidenceDensity, countCitations } from "./debate-conductor.js";
import { reportDegraded } from "./degraded.js";
import { pickCouncilTaskModel } from "./leader.js";
import { tracedGenerate } from "./llm.js";
import { buildLeaderEvaluationPrompt, type LeaderPriorVerdict } from "./prompts.js";
import type { ClarifiedSpec, CouncilCallUsage, CouncilDegradedSink, CouncilLLM, LeaderEvaluation } from "./types.js";

/**
 * R1 fix round 1 (M2) — research_need's Context window (first 3,000 chars of
 * the conversation context) minus the parent context the shared block already
 * carries. When the block covers the whole window, a pointer to it; when there
 * is nothing to strip, the window unchanged.
 */
function researchNeedContext(spec: ClarifiedSpec, conversationContext: string): string {
  const window = conversationContext.slice(0, 3000);
  const beyond = contextBeyondBrief(spec, window);
  return beyond || beyond === window ? beyond : "see the Ongoing Task Context above.";
}

export async function* evaluateResearchNeed(
  spec: ClarifiedSpec,
  leaderModelId: string,
  conversationContext: string,
  llm: CouncilLLM,
  costAware = false,
  /** F3 — receives a `research_need` entry when the decision falls back to "research needed". */
  onDegraded?: CouncilDegradedSink,
): AsyncGenerator<StreamChunk, boolean, unknown> {
  try {
    const modelId = pickCouncilTaskModel("research_need", leaderModelId, costAware);
    const raw = yield* tracedGenerate(llm, {
      phase: "evaluate",
      label: "Leader deciding if research is needed",
      modelId,
      // R1 — two system messages (council-brief.ts): the shared block (its
      // Problem / Constraints lines are the topic and constraints that used to
      // open the prompt), then the instructions.
      system: joinCouncilSystem(
        ...buildCouncilSharedParts(spec),
        `You are deciding whether a codebase research phase is needed before a multi-expert discussion.\n` +
          `If the discussion topic requires knowledge of specific files, functions, errors, or configurations in the codebase, answer true.\n` +
          `If the discussion is about general strategy, architecture concepts, or trade-offs that don't need codebase data, answer false.\n` +
          `Output ONLY: {"needsResearch": true/false, "reason": "one sentence"}`,
      ),
      // Fix round 1 (M2): the block already carries the parent context this
      // window starts with; send only the rest, or point at the block.
      prompt: `Context: ${researchNeedContext(spec, conversationContext)}`,
      maxTokens: 256,
    });
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]) as { needsResearch?: boolean };
      return parsed.needsResearch === true;
    }
    // Same default as the catch below, previously silent.
    const reason = `leader returned no JSON object (${raw.length} chars); defaulting to research`;
    logger.error("orchestrator", `[council] research-need evaluation: ${reason}`, {
      leaderModelId,
      rawHead: raw.slice(0, 160),
    });
    reportDegraded(onDegraded, "research_need", new Error(reason), "recovered");
  } catch (err) {
    // Default to research for safety — but name the failure (council probe:
    // this leader call failed silently on the wrong credential).
    const described = describeError(err);
    logger.error("orchestrator", "[council] research-need evaluation failed, defaulting to research", {
      leaderModelId,
      error: described.message,
      errorCode: described.code,
      errorType: described.type,
      status: described.status,
    });
    reportDegraded(onDegraded, "research_need", err, "recovered");
  }
  return true;
}

export async function* evaluateDebate(
  spec: ClarifiedSpec,
  exchangeText: string,
  round: number,
  leaderModelId: string,
  llm: CouncilLLM,
  costAware = false,
  // When set, evaluate with this exact model instead of the cost-tier pick — used
  // by the call-site fallback loop to re-run a round eval on a healthy panel model
  // after the leader's provider rejected the eval payload (Console Go "Upstream
  // request failed" on glm/kimi; observed session dd34c59c63e9).
  modelOverride?: string,
  /** Feature B — resolved council debate language (undefined → English). */
  debateLanguage?: string,
  /**
   * Panel role labels active this round. Threaded so the eval schema can carry
   * per-criterion stances (see buildLeaderEvaluationPrompt) — the data behind
   * the stance matrix and the rail's split sigils, at no extra model call.
   */
  participantRoles?: readonly string[],
  /**
   * Usage sink for the leader's own spend. The leader is billed like any
   * panelist — grading every round is the single largest non-panel cost — so
   * omitting it from the rail's ledger would understate the run. Attributed to
   * the "leader" row rather than to any debater.
   */
  onLeaderUsage?: (usage: CouncilCallUsage, modelUsed: string) => void,
  /**
   * B1 — the leader's own per-criterion verdict from the PREVIOUS round, with the
   * reason it gave. Without this the judge re-derived every criterion from a tail
   * of the transcript each round, so a criterion it had already marked MET could
   * regress once the supporting exchange scrolled out of view.
   */
  priorVerdicts?: readonly LeaderPriorVerdict[],
  /**
   * C2 — this round's item-scoped focus text (`CouncilConfig.perRoundFocus`),
   * when the debate was scoped to argue one item per round. Threaded straight
   * to `buildLeaderEvaluationPrompt`'s own `focus` field.
   */
  itemFocusText?: string,
  /** F3 — told WHY this attempt produced no evaluation (call failure, no JSON, parse failure). */
  onFailure?: (err: unknown) => void,
  /** S1c — validated grounding-verify rows, rendered as the "Verified evidence" section. */
  verifiedEvidence?: string,
  /**
   * Fix round 1, I1 — this is the planned last round. The code-forced
   * mid-debate research on weak density is skipped: no round is left to use
   * its findings, and grounding-verify already acted on the same signal.
   */
  finalRound = false,
): AsyncGenerator<StreamChunk, LeaderEvaluation | null, unknown> {
  try {
    const { system, prompt } = buildLeaderEvaluationPrompt({
      spec,
      exchangeLogs: exchangeText,
      round,
      language: debateLanguage,
      participants: participantRoles,
      priorVerdicts,
      focus: itemFocusText,
      verifiedEvidence,
    });
    const modelId = modelOverride ?? pickCouncilTaskModel("evaluate_round", leaderModelId, costAware);
    const raw = yield* tracedGenerate(llm, {
      phase: "evaluate",
      label: modelOverride
        ? `Leader evaluating round ${round} (fallback: ${modelOverride})`
        : `Leader evaluating round ${round}`,
      modelId,
      system,
      prompt,
      // Raised from 1024: nextRoundFocus is now the FIRST schema field, and the
      // whole eval is parsed by a single JSON.parse that returns null on any
      // truncation — a tight budget could clip the JSON and null the round's
      // outcome. 1536 keeps the focus line + criteria array intact.
      maxTokens: 1536,
      onUsage: onLeaderUsage ? (usage) => onLeaderUsage(usage, modelId) : undefined,
    });
    const jsonStr = extractEvalJson(raw);
    if (jsonStr) {
      const parsed = JSON.parse(jsonStr) as Partial<LeaderEvaluation>;

      const citationCount = countCitations(exchangeText);
      const evidenceDensity = computeEvidenceDensity(exchangeText);
      const disagreementResolved = citationCount;

      let needsResearch = parsed.needsResearch ?? false;
      let researchQuery = parsed.researchQuery;
      if (!needsResearch && !finalRound && round >= 2 && evidenceDensity < 0.3) {
        needsResearch = true;
        researchQuery = `Verify claims from debate round ${round} on: ${spec.problemStatement.slice(0, 80)}`;
      }

      const rawExtend = (parsed as { extendRounds?: unknown }).extendRounds;
      let extendRounds: number | undefined;
      if (typeof rawExtend === "number" && Number.isFinite(rawExtend) && rawExtend > 0) {
        // Hard-cap leader's per-evaluation extension request so a hallucinated
        // 100 doesn't blow past the absolute ceiling check elsewhere.
        extendRounds = Math.min(3, Math.floor(rawExtend));
      }

      return {
        allCriteriaMet: parsed.allCriteriaMet ?? false,
        criteriaStatus: parsed.criteriaStatus ?? [],
        unresolvedPoints: parsed.unresolvedPoints ?? [],
        needsResearch,
        researchQuery,
        shouldContinue: parsed.shouldContinue ?? true,
        reason: parsed.reason ?? "",
        evidenceDensity,
        disagreementResolved,
        extendRounds,
        nextRoundFocus:
          typeof (parsed as { nextRoundFocus?: unknown }).nextRoundFocus === "string" &&
          (parsed as { nextRoundFocus: string }).nextRoundFocus.trim()
            ? (parsed as { nextRoundFocus: string }).nextRoundFocus.trim()
            : undefined,
      };
    }
    // F3a — no JSON object found in the model output. Log a diagnosable snippet
    // (No-Silent-Catch) before falling through to null so eval-unavailable is
    // never a black box — earlier this returned null silently and the only signal
    // was the "evaluation unavailable" round label.
    console.warn(
      `[council] round-${round} eval: no JSON object in output from ${modelOverride ?? leaderModelId} ` +
        `(${raw.length} chars): ${raw.slice(0, 160).replace(/\s+/g, " ")}`,
    );
    onFailure?.(new Error(`no JSON object in evaluation output (${raw.length} chars)`));
  } catch (err) {
    // F3a — parse or generate failure. Log with context instead of swallowing:
    // which model, which round, the message. The debate still continues (returns
    // null → eval-unavailable), but the failure is now diagnosable remotely.
    const { message, ...fields } = describeError(err);
    console.error(`[council] round-${round} eval failed on ${modelOverride ?? leaderModelId}: ${message}`, {
      round,
      ...fields,
      stack: (err as Error)?.stack?.split("\n").slice(0, 3),
    });
    onFailure?.(err);
  }
  return null;
}

/**
 * F3b — robustly extract the leader-evaluation JSON object from a model's raw
 * output. Replaces a greedy `/\{[\s\S]*\}/` match that could swallow prose,
 * multiple objects, or a trailing partial object into an unparseable span.
 *
 * Strategy: strip code fences, then brace-scan and return the LAST fully
 * balanced top-level `{…}` object (the eval schema is emitted last, after any
 * chain-of-thought prose). Returns null only when no balanced object exists.
 * Deterministic, no LLM call. Braces inside string values are rare in the
 * machine-emitted eval payload; a real tokenizer would be overkill here.
 */
export function extractEvalJson(raw: string): string | null {
  if (!raw) return null;
  const unfenced = raw.replace(/```(?:json)?/gi, "").replace(/```/g, "");
  let best: string | null = null;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < unfenced.length; i++) {
    const ch = unfenced[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) best = unfenced.slice(start, i + 1);
      }
    }
  }
  return best;
}

/**
 * Format a speaker list as newline-joined "Name — lens" rows for the composing
 * placeholder (A: live debate preview). Prefers the concrete `focus`, falls back
 * to the one-sentence `lens`, then to bare name. Dedups identical rows so a
 * speaker in multiple pairs renders once. Returns undefined when nothing useful
 * is available so the UI falls back to label-only.
 */
/**
 * Project a leader evaluation's `criteriaStatus` onto the PINNED spec criteria,
 * returning a boolean[] index-aligned to `pinned` (B2/B3). The eval prompt asks
 * for one entry per criterion in order, so index alignment is the primary path;
 * when the model drifts (wrong count/order) we fall back to a case-insensitive
 * substring match either direction. An unmatched criterion carries forward
 * `priorMet[i]` when a prior verdict exists (C2b — see `alignCriteriaField`);
 * with no prior (round 1) it defaults to not-met, so a hallucinated "all met"
 * still never silently marks an untouched criterion done.
 *
 * @testonly runDebate projects through `alignCriteriaField` directly (see the
 * comment at its call site in debate.ts); only tests import this wrapper.
 */
export function alignCriteriaMet(
  pinned: string[],
  status: Array<{ criterion?: string; met?: boolean }>,
  priorMet?: readonly boolean[],
): boolean[] {
  return alignCriteriaField(pinned, status, (s) => s?.met === true, priorMet).values;
}

/**
 * Same projection as `alignCriteriaMet`, but for the leader's `deferred` flag —
 * "this criterion is only closable after the debate (code landed / tests run)".
 * An unmatched criterion carries forward `priorDeferred[i]` when a prior exists
 * (C2b); with no prior it defaults to FALSE, since mis-labelling a debatable
 * criterion as deferred would silently retire it from the debate's goals, which
 * is the worse failure.
 */
export function alignCriteriaDeferred(
  pinned: string[],
  status: Array<{ criterion?: string; deferred?: boolean }>,
  priorDeferred?: readonly boolean[],
): boolean[] {
  return alignCriteriaField(pinned, status, (s) => s?.deferred === true, priorDeferred).values;
}

/**
 * B1 — same projection, for the leader's per-criterion `evidence` prose. An
 * unmatched criterion carries forward `priorEvidence[i]` when a prior exists
 * (C2b); with no prior it defaults to "" so a mismatched entry renders "(no
 * reason recorded)" rather than attributing another criterion's reasoning to
 * this one.
 */
export function alignCriteriaEvidence(
  pinned: string[],
  status: Array<{ criterion?: string; evidence?: string }>,
  priorEvidence?: readonly string[],
): string[] {
  return alignCriteriaField(pinned, status, (s) => (typeof s?.evidence === "string" ? s.evidence : ""), priorEvidence)
    .values;
}

/**
 * B1 — assemble the previous round's verdict for the leader's next evaluation.
 * Returns [] when nothing is pinned or no evaluation has landed yet (round 1),
 * which renders as an empty block.
 */
export function buildPriorVerdicts(
  criteria: string[],
  met: readonly boolean[],
  deferred: readonly boolean[],
  evidence: readonly string[],
): LeaderPriorVerdict[] {
  if (criteria.length === 0 || met.length === 0) return [];
  return criteria.map((criterion, i) => ({
    criterion,
    met: met[i] === true,
    deferred: deferred[i] === true,
    evidence: evidence[i] ?? "",
  }));
}

/**
 * C2b — carry-forward for a pinned criterion this round's reply never touched.
 *
 * When the count matches, index alignment is the primary path and every pinned
 * criterion is treated as addressed (unchanged from before C2b) — a leader that
 * reports the right number of entries is assumed to have graded all of them,
 * even a fresh "not met". Only the substring-fallback branch (count mismatch)
 * can produce a true omission, and per-round item scoping (`perRoundFocus`)
 * makes that branch common: a leader asked about item 2 has every reason to
 * report on item 2 alone.
 *
 * On an unmatched criterion: if `prior` holds a value at that index, carry it
 * forward (mark `carried[i] = true`) instead of resetting to `pick(undefined)`.
 * This is a plain copy, never a merge — a carried "met" stays whatever it was
 * (met or unmet) last round, so an unmet criterion can never be upgraded by
 * carrying, and a criterion the leader DID match this round always takes the
 * fresh value (carry never overrides a real match). No prior (round 1, or a
 * caller that omits the argument) behaves exactly as before: `pick(undefined)`.
 */
export function alignCriteriaField<T extends { criterion?: string }, V>(
  pinned: string[],
  status: T[],
  pick: (s: T | undefined) => V,
  prior?: readonly V[],
): { values: V[]; carried: boolean[] } {
  const aligned = status.length === pinned.length;
  const carried: boolean[] = [];
  const values = pinned.map((crit, i) => {
    if (aligned) {
      carried.push(false);
      return pick(status[i]);
    }
    const norm = crit.trim().toLowerCase();
    const hit = status.find((s) => {
      const sc = (s.criterion ?? "").trim().toLowerCase();
      return sc.length > 0 && (sc.includes(norm) || norm.includes(sc));
    });
    if (!hit && prior && i < prior.length) {
      carried.push(true);
      return prior[i];
    }
    carried.push(false);
    return pick(hit);
  });
  return { values, carried };
}
