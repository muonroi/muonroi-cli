/**
 * Status-bar and cost-log accounting of one usage event (moved from Agent.recordUsage,
 * Agent split phase 2). Pure of the Agent: recordUsage reads every field it needs
 * through `this` (orchestrator-status-identity.test.ts calls it with a plain owner)
 * and passes the values here.
 */

import { getModelInfo } from "../models/registry.js";
import { hasUnknownPrice } from "../providers/custom/catalog.js";
import type { ProviderId } from "../providers/types.js";
import { addRunSpend, statusBarStore } from "../state/status-bar-store.js";
import type { UsageSource } from "../types/index";
import { appendCostLog } from "../usage/cost-log.js";
import { sanitizeInputTokens } from "../usage/estimator.js";
import { noticeFirstUnpricedSpend } from "../usage/unpriced-notice.js";
import { logger } from "../utils/logger.js";

export interface UsageAccountingInput {
  usage: {
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  source: UsageSource;
  /** The model the call was billed to. */
  model: string;
  providerId: ProviderId;
  /** The model the status bar shows: the owning orchestrator's for an orchestrator, else `model`. */
  displayModel: string;
  ownsSessionCost: boolean;
  /** Prompt breakdown of a `message` call; undefined for every other source. */
  breakdown: Record<string, number> | undefined;
}

export function applyUsageAccounting({
  usage,
  source,
  model,
  providerId,
  displayModel,
  ownsSessionCost,
  breakdown,
}: UsageAccountingInput): void {
  // Update status bar token counters + provider/model + cache metrics + cost
  const prev = statusBarStore.getState();
  const info = getModelInfo(model);
  const totalInput = usage.inputTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheCreate = usage.cacheCreationTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const priceIn = info?.inputPrice ?? 0;
  const priceCached = info?.cachedInputPrice ?? priceIn * 0.1;
  const priceOut = info?.outputPrice ?? 0;
  // API inputTokens includes cacheRead — subtract to get non-cached portion
  const nonCachedInput = Math.max(0, totalInput - cacheRead - cacheCreate);
  const turnCostMicros = nonCachedInput * priceIn + cacheRead * priceCached + cacheCreate * priceIn + output * priceOut;
  // F5 — ctx_tokens reflects the CURRENT call's input size (≈ context
  // window usage), not cumulative. Lets the user see "how full is my
  // window" instead of "how much have I billed in total this session".
  // Pair with context-fill % derived from model contextWindow.
  const ctxWindow = info?.contextWindow ?? 0;
  const ctxPct = ctxWindow > 0 ? Math.min(100, Math.round((totalInput / ctxWindow) * 100)) : undefined;
  const unpriced = hasUnknownPrice(info);
  noticeFirstUnpricedSpend(prev.spend_unknown, unpriced, model);
  statusBarStore.setState({
    in_tokens: prev.in_tokens + totalInput,
    out_tokens: prev.out_tokens + output,
    cache_read_tokens: (prev.cache_read_tokens ?? 0) + cacheRead,
    cache_creation_tokens: (prev.cache_creation_tokens ?? 0) + cacheCreate,
    ...addRunSpend(prev, turnCostMicros / 1_000_000, ownsSessionCost, unpriced),
    provider: providerId,
    // Auxiliary usage is billed to its actual model, but does not replace
    // the owning orchestrator shown in the TUI.
    model: displayModel,
    ctx_tokens: totalInput,
    ctx_pct: ctxPct,
  });

  // Compaction owns its cost-log row: compactForContext appends exactly one
  // per billed summary call (callsite orchestrator.compaction, or
  // orchestrator.compaction.rejected for a rejected-but-billed summary) with
  // the summarizing model's own provider, iteration and duration. Writing a
  // second row here double-counted every compaction in `usage report --by
  // callsite` (186 rows for 93 compactions, 2026-11-02..04) and stamped it
  // with the session's provider rather than the summarizer's.
  if (source === "compaction") return;

  // Append to cost-log JSONL so `usage report --by callsite` can surface
  // where orchestrator/task/title traffic is actually spending.
  // Best-effort: failures inside appendCostLog are swallowed (see cost-log.ts).
  // Sanitize actualInputTokens for providers that return
  // implausibly low prompt_tokens (e.g. 10) regardless of prompt size.
  const estIn = breakdown
    ? Math.ceil(((breakdown.systemChars ?? 0) + (breakdown.messagesChars ?? 0) + (breakdown.toolsChars ?? 0)) / 4)
    : 0;
  const actualInput = sanitizeInputTokens(totalInput, estIn);
  appendCostLog({
    ts: Date.now(),
    provider: providerId,
    model,
    estimatedUsd: turnCostMicros / 1_000_000,
    callsite: `orchestrator.${source}`,
    phase: source,
    actualInputTokens: actualInput,
    actualOutputTokens: output,
    cachedInputTokens: cacheRead,
    systemChars: breakdown?.systemChars,
    promptChars: breakdown?.messagesChars,
    breakdown,
  }).catch((err: unknown) => {
    logger.warn("orchestrator", "recordUsage: cost-log append failed", {
      source,
      model,
      error: (err as Error)?.message,
    });
  });
  // Don't clear breakdown — onStepFinish fires recordUsage per step within
  // the same streamText call, and they all share the same prompt structure.
  // It is overwritten on the next streamText setup, which is the right scope.
}
