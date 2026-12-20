/**
 * src/orchestrator/compaction-input-budget.ts
 *
 * Bound a compaction model's input to its own window: the fit check the proposer skips on, and the
 * head/tail cap of the summarizer prompt.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports both functions for its existing importers.
 */

import { logger } from "../utils/logger.js";
import { countTokens } from "./token-counter.js";

/** Fraction of a model's window its compaction INPUT may occupy (the rest is output + framing). */
const SUMMARIZER_INPUT_WINDOW_FRACTION = 0.6;

/**
 * True when `text` cannot fit `contextWindowTokens` as compaction input. Cheap
 * exit first (BPE never yields more tokens than characters), so a short prompt
 * never pays for tokenization. Unknown window (0) = no bound known = false.
 */
export function exceedsModelInputBudget(text: string, contextWindowTokens: number): boolean {
  if (!(contextWindowTokens > 0)) return false;
  const budget = Math.floor(contextWindowTokens * SUMMARIZER_INPUT_WINDOW_FRACTION);
  if (text.length <= budget) return false;
  return countTokens(text) > budget;
}

/**
 * Bound the summarizer prompt to the summarizer model's own window: keep the
 * head (task setup, prior summary) and the tail (recent work, the summary
 * instructions — which are appended last) and mark the elided middle.
 */
export function capSummarizerInput(text: string, contextWindowTokens: number): string {
  if (!exceedsModelInputBudget(text, contextWindowTokens)) return text;
  const budgetTokens = Math.floor(contextWindowTokens * SUMMARIZER_INPUT_WINDOW_FRACTION);
  const tokens = countTokens(text);
  // Scale chars by the measured chars/token ratio, with 10% slack for the marker
  // and for the uneven density of the head vs the tail.
  const keepChars = Math.max(1, Math.floor(text.length * (budgetTokens / tokens) * 0.9));
  const headChars = Math.floor(keepChars * 0.4);
  const tailChars = keepChars - headChars;
  const elided = text.length - headChars - tailChars;
  logger.warn("orchestrator", "[compaction] summarizer input capped to the summarizer's context window", {
    contextWindow: contextWindowTokens,
    inputTokens: tokens,
    budgetTokens,
    elidedChars: elided,
  });
  return (
    `${text.slice(0, headChars)}\n\n[... ${elided} characters of the middle of the conversation elided to fit ` +
    `the summarizer's context window ...]\n\n${text.slice(text.length - tailChars)}`
  );
}
