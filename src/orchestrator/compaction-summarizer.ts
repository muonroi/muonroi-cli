/**
 * One job: produce a compaction's checkpoint summary and bill every attempt — the compact model,
 * then ONE retry with the session's main model, then a deterministic no-LLM stub — with the
 * sub-session / agent-focus instructions handed to every attempt, usage_events + cost-log rows for
 * rejected and accepted summaries, and the summary reconciled with the host checkpoint ledger
 * (moved from CompactionRunner.compactForContext).
 */

import { detectProviderForModel } from "../providers/runtime.js";
import { appendCostLog } from "../usage/cost-log.js";
import { projectCostUSD } from "../usage/estimator.js";
import { logger } from "../utils/logger.js";
import { getCompactionFocus } from "./compact-request.js";
import {
  buildMechanicalCompactionStub,
  type CompactionUsage,
  generateCompactionSummary,
  getBilledCompactionUsage,
  type PreparedCompaction,
  reconcileCheckpointSummary,
} from "./compaction";
import { buildCompactionCustomInstructions } from "./compaction-consult.js";
import {
  clearCompactionModelCooldown,
  isCompactionModelCoolingDown,
  markCompactionModelCooldown,
} from "./compaction-model-cooldown.js";
import { markProposerStalled } from "./compaction-stall-notice.js";
import type { CompactionView } from "./compaction-view.js";

/** The chain's summary, its usage, the model that produced it, and whether the no-LLM stub did. */
export interface CompactionSummaryOutcome {
  readonly summary: string;
  readonly compactUsage: CompactionUsage;
  readonly summaryModelId: string;
  readonly usedMechanicalSummary: boolean;
  /** When the summarizer phase started (the cost rows' `ts` and `durationMs` base). */
  readonly compactStartedAt: number;
}

/**
 * Summarize `preparation`; the caller has already checked `view.session`. Never throws on a model
 * failure. The caller bills the outcome with billCompactionSummary right before persisting it.
 */
export async function summarizeCompaction(
  view: CompactionView,
  preparation: PreparedCompaction,
  compactModelId: string,
  signal: AbortSignal,
): Promise<CompactionSummaryOutcome> {
  const compactStartedAt = Date.now();
  const isSubSession = await (async () => {
    try {
      if (!view.session) return false;
      const { getDatabase } = await import("../storage/db.js");
      const db = getDatabase();
      const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(view.session.id) as
        | { parent_session_id: string | null }
        | undefined;
      return !!row?.parent_session_id;
    } catch (err) {
      // Unknown parentage is treated as a top-level session.
      logger.warn("orchestrator", "[compactForContext] sub-session lookup failed; treating as top-level", {
        sessionId: view.session?.id,
        error: (err as Error)?.message,
      });
      return false;
    }
  })();

  // C2 — the summarizing compaction is performed by a DIFFERENT model
  // (`proposeCompaction` / `generateCompactionSummary`) that only sees a
  // serialized transcript; it cannot know which files the working agent still
  // needs open. When the main-context agent HAS said what must survive (the
  // `focus` argument of the `compact` tool), hand that to the summarizer as a
  // hard requirement, MERGED with (never replacing) the sub-session
  // instruction. Measured harm without it: interaction_logs id=6313
  // (session e28336959a62, 2026-09-09T02:30:54.991Z, 61472 -> 24470 tokens),
  // after which the agent re-read the files it was working on.
  let customInstructions: string | undefined;
  try {
    customInstructions = buildCompactionCustomInstructions({ isSubSession, agentFocus: getCompactionFocus() });
  } catch (err) {
    // Fail open — a fault in the consult path must never block a compaction.
    logger.warn("orchestrator", "[compactForContext] agent focus lookup failed", {
      error: (err as Error)?.message,
    });
    customInstructions = buildCompactionCustomInstructions({ isSubSession, agentFocus: null });
  }

  // Round 9 (G11a): `generateCompactionSummary` (via `summarizeConversation`)
  // makes a tool-less auxiliary LLM call — the SAME quirk-prone shape as
  // `proposeCompaction` above (which already treats ANY failure as
  // non-fatal). This call had NO caller-side catch at all: measured live,
  // step-3.5-flash's `ToolCallMarkupLeakError` (the tool-markup guard fires
  // on every tool-less call, not just proposeCompaction's) propagated
  // straight out of this `await`, uncaught, all the way through
  // `compactForContext` and the sub-session's own turn — ending it
  // completely empty ("No assistant messages found to absorb"), raw
  // `<tool_call>` markup left on screen.
  //
  // Round 10 (G8 HIGH A): round 9's fix skipped compaction entirely on ANY
  // failure — safe for one bad turn, but the compact model is resolved
  // DETERMINISTICALLY (same tier lookup every time), so a PERSISTENT quirk
  // (this exact model always leaking markup on this exact session's
  // transcript shape) meant compaction would never succeed again for the
  // rest of that session: unbounded context growth toward a real provider
  // overflow, plus one wasted doomed network call every single turn. Fixed
  // with a bounded retry chain that always eventually succeeds:
  //   1. the compact model (unless already cooling down from a prior
  //      failure this session — see compaction-model-cooldown.ts);
  //   2. ONE retry with the session's OWN main model (`view.modelId`) —
  //      skipped when it IS the compact model already, since retrying the
  //      identical model/prompt would just reproduce the same failure;
  //   3. a deterministic, NO-LLM mechanical stub
  //      (`buildMechanicalCompactionStub`) that always succeeds and always
  //      shrinks the kept window exactly like a real summary would.
  // Whichever model fails is put on a per-session cooldown so a further
  // compaction attempt THIS session does not re-attempt a model already
  // known to be doomed — it goes straight to the next step in the chain.
  let summary: string;
  let compactUsage: CompactionUsage;
  let summaryModelId = compactModelId;
  let usedMechanicalSummary = false;
  const sessionIdForCooldown = view.session!.id;

  const tryGenerateSummary = async (modelId: string) => {
    if (isCompactionModelCoolingDown(sessionIdForCooldown, modelId)) {
      throw new Error(`compaction model ${modelId} is cooling down after a recent failure this session`);
    }
    try {
      const result = await generateCompactionSummary(
        modelId,
        preparation,
        customInstructions,
        signal,
        view.getPromptCacheSessionId(),
      );
      // A success resets the backoff: the next failure starts at the base cooldown again.
      clearCompactionModelCooldown(sessionIdForCooldown, modelId);
      return result;
    } catch (err) {
      markCompactionModelCooldown(sessionIdForCooldown, modelId);
      // A summary REJECTED as empty/truncated was still billed (session
      // 4edc02516a92: 15 empty summaries, each at its output cap). Attribute
      // that waste to the model that spent it under the same `compaction`
      // source, so usage_events shows it instead of hiding it behind the
      // fallback that eventually succeeded. Provider throws carry zero.
      const billed = getBilledCompactionUsage(err);
      if (billed.promptTokens > 0 || billed.completionTokens > 0) {
        view.recordUsage(
          {
            inputTokens: billed.promptTokens,
            outputTokens: billed.completionTokens,
            cacheReadTokens: billed.cacheReadTokens,
            cacheCreationTokens: billed.cacheWriteTokens,
          },
          "compaction",
          modelId,
        );
        const failedProvider = detectProviderForModel(modelId);
        appendCostLog({
          ts: compactStartedAt,
          provider: failedProvider,
          model: modelId,
          estimatedUsd: projectCostUSD(failedProvider, modelId, billed.promptTokens, billed.completionTokens),
          callsite: "orchestrator.compaction.rejected",
          phase: "compaction",
          iteration: view.compactionIteration,
          actualInputTokens: billed.promptTokens,
          actualOutputTokens: billed.completionTokens,
          cachedInputTokens: billed.cacheReadTokens,
          cacheCreationTokens: billed.cacheWriteTokens,
          durationMs: Date.now() - compactStartedAt,
        }).catch((logErr: unknown) => {
          logger.warn("orchestrator", "[compactForContext] cost-log append for rejected summary failed", {
            modelId,
            error: (logErr as Error)?.message,
          });
        });
      }
      throw err;
    }
  };

  const logSummaryFailure = (stage: string, err: unknown): void => {
    const errMessage = err instanceof Error ? err.message : String(err);
    const errStack = err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined;
    logger.warn("orchestrator", `Compaction summary failure (${stage})`, { error: errMessage, stack: errStack });
  };

  try {
    const result = await tryGenerateSummary(compactModelId);
    summary = result.summary;
    compactUsage = result.usage;
  } catch (firstErr) {
    logSummaryFailure("compact model", firstErr);
    if (view.modelId !== compactModelId) {
      try {
        const result = await tryGenerateSummary(view.modelId);
        summary = result.summary;
        compactUsage = result.usage;
        summaryModelId = view.modelId;
        markProposerStalled(`Compaction fell back to the main model (${view.modelId}) after ${compactModelId} failed.`);
      } catch (secondErr) {
        logSummaryFailure("main model fallback", secondErr);
        summary = buildMechanicalCompactionStub(preparation);
        compactUsage = { promptTokens: 0, completionTokens: 0 };
        usedMechanicalSummary = true;
        markProposerStalled(
          `Compaction summarizers failed (${compactModelId} and ${view.modelId}) — used a mechanical fallback (no LLM). Context still shrank.`,
        );
      }
    } else {
      summary = buildMechanicalCompactionStub(preparation);
      compactUsage = { promptTokens: 0, completionTokens: 0 };
      usedMechanicalSummary = true;
      markProposerStalled(
        `Compaction summarizer (${compactModelId}) failed — used a mechanical fallback (no LLM). Context still shrank.`,
      );
    }
  }

  return { summary, compactUsage, summaryModelId, usedMechanicalSummary, compactStartedAt };
}

/**
 * Record the summary's usage (usage_events, source `compaction`) and its cost-log row, then
 * reconcile it with the checkpoint ledger; returns the summary to persist. Synchronous on purpose:
 * the caller runs it in the same synchronous segment as appendCompaction, as the unsplit method
 * did, so a fire-and-forget cost-log failure is still logged after the compaction row is written.
 */
export function billCompactionSummary(
  view: CompactionView,
  preparation: PreparedCompaction,
  outcome: CompactionSummaryOutcome,
): string {
  const { compactUsage, summaryModelId, compactStartedAt } = outcome;
  let { summary } = outcome;
  // Record compaction usage in usage_events under a dedicated `compaction`
  // source. Previously this was cost-log-ONLY ("overhead, not user spend"),
  // which made compaction cost INVISIBLE to `usage forensics` — you could not
  // tell how much a bloated context (e.g. redundant reads) cost to compact.
  // Measurement-first: overhead must be attributable, not hidden. It has its
  // own source so it never inflates the `message` bucket.
  // Round 10: attribute usage/cost to whichever model actually produced the
  // summary (`summaryModelId` — the compact model, the main-model fallback,
  // or unchanged from `compactModelId` when the mechanical stub was used,
  // where `compactUsage` is zero anyway so the id barely matters).
  view.recordUsage(
    {
      inputTokens: compactUsage.promptTokens,
      outputTokens: compactUsage.completionTokens,
      cacheReadTokens: compactUsage.cacheReadTokens,
      cacheCreationTokens: compactUsage.cacheWriteTokens,
    },
    "compaction",
    summaryModelId,
  );
  const compactProvider = detectProviderForModel(summaryModelId);
  appendCostLog({
    ts: compactStartedAt,
    provider: compactProvider,
    model: summaryModelId,
    estimatedUsd: projectCostUSD(
      compactProvider,
      summaryModelId,
      compactUsage.promptTokens,
      compactUsage.completionTokens,
    ),
    callsite: "orchestrator.compaction",
    phase: "compaction",
    iteration: view.compactionIteration,
    actualInputTokens: compactUsage.promptTokens,
    actualOutputTokens: compactUsage.completionTokens,
    cachedInputTokens: compactUsage.cacheReadTokens,
    cacheCreationTokens: compactUsage.cacheWriteTokens,
    durationMs: Date.now() - compactStartedAt,
  }).catch((logErr: unknown) => {
    logger.warn("orchestrator", "[compactForContext] cost-log append for compaction failed", {
      modelId: summaryModelId,
      error: (logErr as Error)?.message,
    });
  });

  if (preparation.checkpointLedger) summary = reconcileCheckpointSummary(summary, preparation.checkpointLedger);
  return summary;
}
