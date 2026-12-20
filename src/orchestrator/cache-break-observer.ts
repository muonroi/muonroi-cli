/**
 * One job: judge each top-level `message` call against the previous one in the same loop and
 * record a prompt-cache break — an interaction-log row for a main session, a zero-spend cost-log
 * row for a session-less worker. Moved from orchestrator.ts (Agent split phase 4); the tracker
 * stays an Agent field (tests spy on it), read through the host.
 */

import { getModelInfo } from "../models/registry.js";
import type { ProviderId } from "../providers/types.js";
import { logInteraction } from "../storage/index.js";
import type { SessionInfo } from "../types/index";
import { type CacheBreakTracker, isCacheBreakDetectorEnabled } from "../usage/cache-break.js";
import { appendCostLog, CACHE_BREAK_CALLSITE } from "../usage/cost-log.js";
import { logger } from "../utils/logger.js";

/** What the observer reads on the Agent, at call time. */
export interface CacheBreakHost {
  readonly _cacheBreaks: CacheBreakTracker;
  readonly session: SessionInfo | null;
  readonly providerId: ProviderId;
}

/** Scope of the cache-break tracker: the active session, or the session-less worker loop. */
export function cacheBreakScope(host: CacheBreakHost): string {
  return host.session?.id ?? "detached";
}

/**
 * The next top-level call follows a deliberate history rewrite (post-turn
 * compaction or an in-stream compaction step): its cache miss is expected.
 */
export function noteCacheCompaction(host: CacheBreakHost): void {
  host._cacheBreaks.noteCompaction(cacheBreakScope(host));
}

/**
 * Judge this top-level call against the previous one in the same loop
 * (armed per CacheBreakTracker: catalog cache pricing, else a first read > 0). A
 * main session logs `cache_break` to interaction_logs; a detached worker
 * (no session) appends a zero-spend cost-log row, which carries the
 * parentSessionId/delegationId attribution tags of its process.
 */
export function observeCacheBreak(
  host: CacheBreakHost,
  usage: { inputTokens?: number; cacheReadTokens?: number },
  model: string,
): void {
  if (!isCacheBreakDetectorEnabled()) return;
  const inputTokens = usage.inputTokens ?? 0;
  if (inputTokens <= 0) return;
  const result = host._cacheBreaks.observe(cacheBreakScope(host), {
    inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    model,
    // Catalog prices cached input → the model caches: arm from call 1.
    cachePriced: typeof getModelInfo(model)?.cachedInputPrice === "number",
  });
  if (!result?.broken) return;
  const data = {
    missedTokens: result.missedTokens,
    prevInputTokens: result.prevInputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
  };
  if (host.session) {
    logInteraction(host.session.id, "cache_break", { model, inputTokens, data });
    return;
  }
  appendCostLog({
    ts: Date.now(),
    provider: host.providerId,
    model,
    estimatedUsd: 0,
    callsite: CACHE_BREAK_CALLSITE,
    phase: "cache_break",
    cacheBreakMissedTokens: result.missedTokens,
  }).catch((err: unknown) => {
    logger.warn("orchestrator", "cache-break: cost-log append failed", {
      model,
      missedTokens: result.missedTokens,
      error: (err as Error)?.message,
    });
  });
}
