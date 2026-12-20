/**
 * src/orchestrator/compaction-trigger.ts
 *
 * Estimate conversation tokens and decide whether a compaction is due: the window trigger, the
 * cross-turn thrash guard, and the default compaction settings.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports these names for its existing importers.
 */

import type { ModelMessage } from "ai";
import { countTokens } from "./token-counter.js";

export interface CompactionSettings {
  reserveTokens: number;
  keepRecentTokens: number;
}

export const DEFAULT_RESERVE_TOKENS = 16_384;
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
export const POST_TURN_MIN_TOKENS = 2_000;

export function estimateMessageTokens(message: ModelMessage): number {
  if (typeof message.content === "string") return countTokens(message.content);
  // Sizing must use full structured text, never the shortened summarizer view.
  // Binary media uses provider-specific accounting; do not tokenize base64 as text.
  const parts = message.content.filter((part) => part.type !== "image" && part.type !== "file");
  return countTokens(JSON.stringify(parts));
}

export function estimateConversationTokens(
  systemPrompt: string,
  messages: readonly ModelMessage[],
  inFlightText = "",
): number {
  const systemTokens = countTokens(systemPrompt) + (inFlightText ? countTokens(inFlightText) : 0);
  return systemTokens + messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

export function shouldCompactContext(
  contextTokens: number,
  contextWindow: number,
  settings: CompactionSettings,
): boolean {
  return contextTokens > contextWindow - settings.reserveTokens;
}

/**
 * Cross-turn anti-thrash guard: true when a post-turn compaction should be
 * SKIPPED because too few new tokens have accumulated since the last
 * compaction's `tokensAfter` — i.e. the cache-reset cost would not be
 * amortized (observed: session ff932f8568e8 re-compacted after only ~14K
 * new tokens against a 20K floor).
 *
 * `lastAfter === null` means no prior compaction this session — never skip.
 */
export function isCompactionThrash(tokens: number, lastAfter: number | null, minNew: number): boolean {
  return lastAfter !== null && tokens - lastAfter < minNew;
}
