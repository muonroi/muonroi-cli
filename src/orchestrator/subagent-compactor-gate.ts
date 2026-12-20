/**
 * src/orchestrator/subagent-compactor-gate.ts
 *
 * Decide whether an in-loop compaction pass compacts and how much it keeps: the options and their
 * resolution, the G1 token-aware threshold and G2 dynamic keep window, the O2 tail budget, and
 * the C3 read-only pressure estimate that mirrors the same chain.
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports the public names for its existing importers.
 */

import type { ModelMessage } from "ai";
import {
  cumulativeMessageChars,
  findKeepFromIndex,
  messageChars,
  sliceMessageHistory,
} from "./subagent-compactor-history.js";
import { extractFocusTerms, FOCUS_NOTE_MAX_CHARS } from "./subagent-compactor-keep.js";

export interface SubAgentCompactorOptions {
  /** Cumulative message-content char count above which compaction kicks in. */
  thresholdChars?: number;
  /** Number of trailing tool turns kept verbatim. */
  keepLastTurns?: number;
  /** First-N chars of the elided tool output preserved in the stub. */
  outputPreviewChars?: number;
  /**
   * Label embedded in the stub text. Default "sub-agent" (B3 path). Set to
   * "top-level" when the top-level orchestrator loop reuses this compactor
   * (B4). The label is read by the LLM, not by code — it just helps the
   * model understand which loop elided the content.
   */
  label?: string;
  /**
   * F2 — envelope chars OUTSIDE the messages array that still count toward
   * the model's billed input on every step (system prompt + tools schema).
   * The threshold check uses `messagesChars + envelopeChars` so compaction
   * fires when true prompt size exceeds the limit, not just messages[].
   */
  envelopeChars?: number;
  /**
   * G1 — model context window in TOKENS. When provided, the compactor
   * ignores `thresholdChars` and fires when estimated tokens
   * (`(messagesChars + envelopeChars) / CHARS_PER_TOKEN`) exceed
   * `contextWindow * contextFillRatio`. Better than a fixed char threshold
   * because models with different windows (8K vs 128K vs 1M) need
   * proportional caps.
   */
  contextWindowTokens?: number;
  /**
   * G1 — fraction of contextWindow at which compaction kicks in. Default
   * 0.5 — compact once half the window is consumed by prompt. Ignored if
   * `contextWindowTokens` is not set.
   */
  contextFillRatio?: number;
  /**
   * Idea 3 (KEEP_TOOL_IDS lighter veto): explicit list of toolCallIds to keep
   * verbatim this step (from agent emitting "KEEP_TOOL_IDS: id1,id2" in reasoning).
   * These bypass age-based elision even if older than keepLastTurns.
   */
  keepToolIds?: string[];
  /**
   * Idea 4: optional side-effect hook called for tool results we are about to
   * stub (full raw content available here). Fire-and-forget EE persist under
   * source:"tool-artifact" so layer3/ee.query can later fetch "full tool result id=xxx".
   */
  persistArtifact?: (
    toolCallId: string,
    toolName: string,
    fullContent: string,
    reason: string,
    summary?: string,
  ) => void;
  /**
   * Strip reasoning without provider replay metadata from assistant turns
   * older than keepLastTurns.
   */
  stripOldReasoning?: boolean;
  /**
   * O2 — max cumulative chars of the verbatim tail (the last keepLastTurns
   * turns). The G2 shrink is FILL-ratio based, so on a large-context model a
   * read-heavy tail (five 8-30k tool results) stays verbatim at only ~50%
   * fill — pinning every tool round at 60-80k input (measured: July-8 message
   * calls, 83 in the 60-80k bucket = 44% of message-fresh). When set, keepLast
   * is reduced further (floor 2) until the kept tail fits this budget,
   * regardless of fill ratio. High-value results (isHighValueToolResult) are
   * still kept verbatim independently, so only bulk dumps get stubbed.
   * Undefined = off (sub-agent path unchanged).
   */
  tailBudgetChars?: number;
  /**
   * C1 — the preservation focus the MAIN-CONTEXT agent stated (the `focus`
   * argument of the `compact` tool, src/tools/builtin-turn-control.ts). Before this the
   * agent's answer was consumed at tool-engine.ts:2218 and dropped: it could
   * say HOW to compact and nothing read it.
   *
   * Two truthful, non-fuzzy effects, both deterministic:
   *   1. Protection — a tool result whose preview contains one of the focus's
   *      concrete terms (exact, case-insensitive substring containment; see
   *      `extractFocusTerms`) is kept verbatim instead of stubbed.
   *   2. Visibility — every stub written in this pass names the focus, so the
   *      model reading a stub can see what it asked to keep and whether this
   *      particular result matched.
   * Capped at FOCUS_NOTE_MAX_CHARS so a long focus cannot inflate the prompt.
   */
  focusNote?: string;
  /**
   * Reports every tool result this pass removed from the model's view — stubbed
   * by `rewriteOlderToolMessage`, or dropped outright by `sliceMessageHistory`.
   *
   * Exists because this compaction is INVISIBLE to tools: it runs in
   * `prepareStep`, so only the provider sees the rewritten array while tool
   * execute() is handed the array from before it. The dedup layers therefore
   * cannot detect the loss by inspecting `ToolCallOptions.messages`; they have
   * to be told, or they go on pointing at payloads the model can no longer read
   * (measured: nine identical bash calls, all answered with a dead pointer).
   * The evidence for that SDK behaviour — and the probe that re-checks it after
   * an upgrade — lives once in `tool-result-visibility.ts`; do not restate it.
   *
   * The set is derived by diffing input against output, not emitted per elision
   * site, so a future elision path cannot forget to report. Called on every
   * compacting pass with the same ids — consumers must be idempotent.
   */
  onElide?: (toolCallIds: string[]) => void;
  /**
   * Ceiling pressure — stub EVERY older tool result, ignoring the keep-verbatim
   * preferences (isHighValueToolResult, keepToolIds, focus terms). Those are
   * preferences; the hard input ceiling is not. Set only by
   * `fitSubAgentMessagesToCeiling`. Full content is still handed to
   * `persistArtifact`, so retrieve_tool_result can rehydrate it.
   */
  forceElide?: boolean;
  /**
   * Under ceiling pressure, also strip reasoning without replay metadata from
   * assistant messages inside the kept tail. `"all"` includes the most recent
   * assistant message. Set only by `fitSubAgentMessagesToCeiling`.
   */
  stripTailReasoning?: boolean | "all";
}

/** O2 — floor for the tail-budget keepLast shrink; never break the live step's
 * assistant↔tool pairing (that needs at least the current turn). */
const TAIL_BUDGET_MIN_KEEP = 2;

/**
 * G1 — coarse char→token conversion. The real ratio is provider/tokenizer
 * specific (cl100k ≈ 3.5-4 chars/token for English code-heavy content, more
 * for non-English). 4 is the conservative middle ground; over-estimating
 * tokens means we compact slightly earlier, which is the safe direction.
 */
export const CHARS_PER_TOKEN = 4;

/**
 * G2 — the fill ratio at which `computeDynamicParams` FIRST judges the context
 * window to be tightening and starts shrinking the verbatim keep window. Below
 * it the compactor still considers its default keep window safe, which is
 * exactly the property the C3 compaction consult needs before it is allowed to
 * defer a compaction by one step.
 */
export const G2_FIRST_ESCALATION_FILL = 0.6;

export const SUBAGENT_COMPACT_DEFAULT_THRESHOLD = 80_000;
export const SUBAGENT_COMPACT_DEFAULT_KEEP_LAST = 3;
const DEFAULT_OUTPUT_PREVIEW_CHARS = 200;
const DEFAULT_LABEL = "sub-agent";

interface ResolvedOpts {
  thresholdChars: number;
  keepLastTurns: number;
  outputPreviewChars: number;
  label: string;
  envelopeChars: number;
  contextWindowTokens: number;
  contextFillRatio: number;
  keepToolIds: Set<string>;
  persistArtifact?: (
    toolCallId: string,
    toolName: string,
    fullContent: string,
    reason: string,
    summary?: string,
  ) => void;
  stripOldReasoning: boolean;
  tailBudgetChars: number;
  focusNote: string | null;
  focusTerms: string[];
  onElide?: (toolCallIds: string[]) => void;
  forceElide: boolean;
  stripTailReasoning: boolean | "all";
}

export function resolveOpts(o: SubAgentCompactorOptions | undefined): ResolvedOpts {
  const keepIds = new Set((o?.keepToolIds || []).map((s) => String(s).trim()).filter(Boolean));
  const rawFocus = typeof o?.focusNote === "string" ? o.focusNote.trim().replace(/\s+/g, " ") : "";
  const focus = rawFocus.length > 0 ? rawFocus.slice(0, FOCUS_NOTE_MAX_CHARS) : null;
  return {
    thresholdChars: o?.thresholdChars ?? SUBAGENT_COMPACT_DEFAULT_THRESHOLD,
    keepLastTurns: Math.max(0, o?.keepLastTurns ?? SUBAGENT_COMPACT_DEFAULT_KEEP_LAST),
    outputPreviewChars: o?.outputPreviewChars ?? DEFAULT_OUTPUT_PREVIEW_CHARS,
    label: o?.label ?? DEFAULT_LABEL,
    envelopeChars: Math.max(0, o?.envelopeChars ?? 0),
    contextWindowTokens: Math.max(0, o?.contextWindowTokens ?? 0),
    contextFillRatio: Math.min(0.95, Math.max(0.1, o?.contextFillRatio ?? 0.5)),
    keepToolIds: keepIds,
    persistArtifact: o?.persistArtifact,
    stripOldReasoning: o?.stripOldReasoning ?? false,
    tailBudgetChars: Math.max(0, o?.tailBudgetChars ?? 0),
    focusNote: focus,
    focusTerms: extractFocusTerms(focus),
    onElide: o?.onElide,
    forceElide: o?.forceElide === true,
    stripTailReasoning: o?.stripTailReasoning === "all" ? "all" : o?.stripTailReasoning === true,
  };
}

/**
 * O2 — given the fill-ratio-derived keepLast, shrink it further so the kept
 * verbatim tail (the last N tool turns) fits `tailBudgetChars`. Walks keepLast
 * down from its input value, measuring the actual chars of the tail each step,
 * and stops at the first count that fits (or the TAIL_BUDGET_MIN_KEEP floor).
 * Off (returns keepLast unchanged) when tailBudgetChars <= 0.
 */
export function shrinkKeepLastToTailBudget(
  messages: ReadonlyArray<ModelMessage>,
  keepLast: number,
  tailBudgetChars: number,
): number {
  if (tailBudgetChars <= 0 || keepLast <= TAIL_BUDGET_MIN_KEEP) return keepLast;
  let k = keepLast;
  while (k > TAIL_BUDGET_MIN_KEEP) {
    const keepFrom = findKeepFromIndex(messages, k);
    let tailChars = 0;
    for (let i = keepFrom; i < messages.length; i++) tailChars += messageChars(messages[i]!);
    if (tailChars <= tailBudgetChars) return k;
    k -= 1;
  }
  return TAIL_BUDGET_MIN_KEEP;
}

/**
 * G1 + G2 — compute effective threshold (chars) and dynamic keepLastTurns
 * based on context-window utilization. When the prompt approaches the
 * window ceiling we want compaction to fire EARLIER and trim the keep
 * window AGGRESSIVELY so the next round has room to grow.
 */
export function computeDynamicParams(
  promptChars: number,
  opts: ResolvedOpts,
): { effectiveThresholdChars: number; effectiveKeepLastTurns: number; ctxFill: number } {
  const { thresholdChars, keepLastTurns, contextWindowTokens, contextFillRatio } = opts;

  if (contextWindowTokens <= 0) {
    return {
      effectiveThresholdChars: thresholdChars,
      effectiveKeepLastTurns: keepLastTurns,
      ctxFill: 0,
    };
  }

  // G1 — token-aware threshold. Convert window×ratio (tokens) to chars
  // budget, then pick the SMALLER of (env char threshold) and (window
  // budget) so users opting into a tight env override still wins.
  const tokenThresholdChars = contextWindowTokens * contextFillRatio * CHARS_PER_TOKEN;
  const effectiveThresholdChars = Math.min(thresholdChars, tokenThresholdChars);

  // G2 — dynamic keepLastTurns. Below 60% fill, keep default. Between 60-80%
  // halve it (or floor at 2). Above 80%, drop to 1. Floor never goes to 0
  // because that would break the assistant↔tool pairing for the live step.
  const promptTokensEst = promptChars / CHARS_PER_TOKEN;
  const ctxFill = contextWindowTokens > 0 ? promptTokensEst / contextWindowTokens : 0;
  let effectiveKeepLastTurns = keepLastTurns;
  if (ctxFill >= 0.8) effectiveKeepLastTurns = 1;
  else if (ctxFill >= G2_FIRST_ESCALATION_FILL) effectiveKeepLastTurns = Math.max(2, Math.floor(keepLastTurns / 2));

  return { effectiveThresholdChars, effectiveKeepLastTurns, ctxFill };
}

/**
 * C3 — pure, read-only prediction of what `compactSubAgentMessages` WOULD do to
 * this exact input with these exact options. It mirrors the real gate (same
 * resolveOpts → computeDynamicParams → slice → tail-budget shrink →
 * findKeepFromIndex chain) so the compaction consult can decide whether an
 * automatic compaction is imminent WITHOUT performing one.
 *
 * `ctxFill` is 0 when the model's context window is unknown — callers must
 * treat that as "no headroom information", never as "plenty of headroom".
 */
export interface CompactionPressure {
  /** messages chars + envelope chars — the quantity the compactor thresholds on. */
  totalChars: number;
  /** Effective threshold after the G1 token-aware min(). */
  thresholdChars: number;
  /** Estimated prompt tokens (totalChars / CHARS_PER_TOKEN). */
  estPromptTokens: number;
  /** estPromptTokens / contextWindowTokens, or 0 when the window is unknown. */
  ctxFill: number;
  /** True when a call to compactSubAgentMessages with these opts would elide. */
  wouldCompact: boolean;
}

export function estimateCompactionPressure(
  messages: ReadonlyArray<ModelMessage>,
  opts: SubAgentCompactorOptions = {},
): CompactionPressure {
  const resolved = resolveOpts(opts);
  const totalChars = cumulativeMessageChars(messages) + resolved.envelopeChars;
  const estPromptTokens = totalChars / CHARS_PER_TOKEN;
  const { effectiveThresholdChars, effectiveKeepLastTurns, ctxFill } = computeDynamicParams(totalChars, resolved);

  if (totalChars < effectiveThresholdChars) {
    return { totalChars, thresholdChars: effectiveThresholdChars, estPromptTokens, ctxFill, wouldCompact: false };
  }
  const processed = messages.length > 30 ? sliceMessageHistory(messages, 30) : messages;
  const budgetedKeepLast = shrinkKeepLastToTailBudget(processed, effectiveKeepLastTurns, resolved.tailBudgetChars);
  const keepFrom = findKeepFromIndex(processed, budgetedKeepLast);
  return {
    totalChars,
    thresholdChars: effectiveThresholdChars,
    estPromptTokens,
    ctxFill,
    wouldCompact: keepFrom > 0,
  };
}
