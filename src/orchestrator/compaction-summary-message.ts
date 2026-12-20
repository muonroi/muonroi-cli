/**
 * src/orchestrator/compaction-summary-message.ts
 *
 * The checkpoint summary message format: create it, recognise it, read its text.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports these names for its existing importers.
 */

import type { ModelMessage } from "ai";

export const COMPACTION_SUMMARY_HEADER = "[Context checkpoint summary]";

export function createCompactionSummaryMessage(summary: string): ModelMessage {
  return {
    role: "system",
    content: `${COMPACTION_SUMMARY_HEADER}\n${summary.trim()}`,
  };
}

export function isCompactionSummaryMessage(message: ModelMessage | undefined): boolean {
  return message?.role === "system" && typeof message.content === "string"
    ? message.content.startsWith(COMPACTION_SUMMARY_HEADER)
    : false;
}

export function getCompactionSummaryText(message: ModelMessage | undefined): string | null {
  if (!isCompactionSummaryMessage(message) || typeof message?.content !== "string") {
    return null;
  }
  return message.content.slice(COMPACTION_SUMMARY_HEADER.length).trim();
}
