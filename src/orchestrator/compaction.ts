/**
 * src/orchestrator/compaction.ts
 *
 * One job: split a conversation into the slices a compaction summarizes and keeps — the token cut
 * point, the turn prefix of a split turn, the dedup of repeated tool results inside the summarized
 * slices, and the relaxed settings for a retry.
 *
 * It also re-exports the compaction primitives that used to live here (split by responsibility,
 * docs/superpowers/plans/2026-12-20-compaction-module-split.md): the proposer call
 * (compaction-proposer.ts), token estimates + trigger (-trigger), summarizer transcript text
 * (-transcript-text), the summary message format (-summary-message), checkpoint ledger
 * reconciliation (-checkpoint-ledger), the mechanical stub (-mechanical-stub), the input budget
 * (-input-budget), summary-call usage (-summary-usage) and the single-model summary call
 * (-summary-call, prompts in -summary-prompts). Importers and `vi.mock("…/compaction.js")`
 * overrides of proposeCompaction / generateCompactionSummary keep this one specifier.
 */

import type { ModelMessage } from "ai";
import type { CheckpointLedger } from "./compaction-checkpoint-ledger.js";
import { getCompactionSummaryText } from "./compaction-summary-message.js";
import { isRecord, stringifyForSummary } from "./compaction-transcript-text.js";
import { type CompactionSettings, estimateConversationTokens, estimateMessageTokens } from "./compaction-trigger.js";

export {
  type CheckpointLedger,
  isOriginalRequestMessage,
  LEDGER_CHECKPOINT_MAX_TOKENS,
  reconcileCheckpointSummary,
  retainOriginalUserRequest,
} from "./compaction-checkpoint-ledger.js";
export { capSummarizerInput, exceedsModelInputBudget } from "./compaction-input-budget.js";
export { buildMechanicalCompactionStub } from "./compaction-mechanical-stub.js";
export {
  type CompactionProposal,
  type CompactionProposeAction,
  proposeCompaction,
} from "./compaction-proposer.js";
export {
  assertUsableCompactionSummary,
  COMPACTION_MAX_OUTPUT_TOKENS,
  COMPACTION_META_MAX_OUTPUT_TOKENS,
  COMPACTION_TRUNCATED_MIN_CHARS,
  CompactionSummaryRejectedError,
  type CompactionSummaryResult,
  generateCompactionSummary,
  metaCompactionMaxTokens,
  widerSummaryBudget,
} from "./compaction-summary-call.js";
export {
  COMPACTION_SUMMARY_HEADER,
  createCompactionSummaryMessage,
  getCompactionSummaryText,
  isCompactionSummaryMessage,
} from "./compaction-summary-message.js";
export { type CompactionUsage, getBilledCompactionUsage } from "./compaction-summary-usage.js";
export {
  extractUserContent,
  serializeConversation,
  TOOL_RESULT_MAX_CHARS_CONFIGURABLE,
} from "./compaction-transcript-text.js";
export {
  type CompactionSettings,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_RESERVE_TOKENS,
  estimateConversationTokens,
  estimateMessageTokens,
  isCompactionThrash,
  POST_TURN_MIN_TOKENS,
  shouldCompactContext,
} from "./compaction-trigger.js";

export interface CutPointResult {
  firstKeptIndex: number;
  turnStartIndex: number;
  isSplitTurn: boolean;
}

export interface PreparedCompaction {
  previousSummary?: string;
  messagesToSummarize: ModelMessage[];
  turnPrefixMessages: ModelMessage[];
  keptMessages: ModelMessage[];
  firstKeptIndex: number;
  isSplitTurn: boolean;
  tokensBefore: number;
  settings: CompactionSettings;
  checkpointLedger?: CheckpointLedger;
}

const MIN_KEPT_TOKENS_ON_RETRY = 4000;

function hashString(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h.toString(36);
}

const DEDUP_MIN_CHARS = 500;

/**
 * Dedup identical tool-result payloads inside a slice destined for summarization.
 * Repeated reads of an unchanged file inflate the summarize prompt with
 * (truncated) duplicates that cost tokens and add zero new context.
 */
function dedupToolResultsWithState(messages: ModelMessage[], seenHashes: Set<string>): ModelMessage[] {
  return messages.map((msg) => {
    if (msg.role !== "tool" || !Array.isArray(msg.content)) return msg;
    const parts = msg.content as unknown[];
    const newContent = parts.map((part) => {
      if (!isRecord(part) || part.type !== "tool-result") return part;
      const serialized = stringifyForSummary((part as Record<string, unknown>).output);
      if (serialized.length < DEDUP_MIN_CHARS) return part;
      const hash = hashString(serialized);
      if (seenHashes.has(hash)) {
        const toolName =
          typeof (part as Record<string, unknown>).toolName === "string"
            ? ((part as Record<string, unknown>).toolName as string)
            : "tool";
        return {
          ...(part as Record<string, unknown>),
          output: `[Identical to earlier ${toolName} result; ${serialized.length} chars elided]`,
        };
      }
      seenHashes.add(hash);
      return part;
    });
    return { ...msg, content: newContent as typeof msg.content };
  });
}

function isValidCutPoint(message: ModelMessage): boolean {
  return message.role !== "tool";
}

function findTurnStartIndex(messages: ModelMessage[], entryIndex: number, startIndex: number): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (messages[i]?.role === "user") {
      return i;
    }
  }
  return -1;
}

export function findCutPoint(messages: ModelMessage[], startIndex: number, keepRecentTokens: number): CutPointResult {
  const cutPoints: number[] = [];
  for (let i = startIndex; i < messages.length; i++) {
    if (isValidCutPoint(messages[i])) {
      cutPoints.push(i);
    }
  }

  if (cutPoints.length === 0) {
    return { firstKeptIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }

  let accumulatedTokens = 0;
  let cutIndex = cutPoints[0];

  for (let i = messages.length - 1; i >= startIndex; i--) {
    accumulatedTokens += estimateMessageTokens(messages[i]);
    if (accumulatedTokens >= keepRecentTokens) {
      cutIndex = cutPoints.find((index) => index >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  const cutMessage = messages[cutIndex];
  const isUserMessage = cutMessage?.role === "user";
  const turnStartIndex = isUserMessage ? -1 : findTurnStartIndex(messages, cutIndex, startIndex);

  return {
    firstKeptIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !isUserMessage && turnStartIndex !== -1,
  };
}

export function prepareCompaction(
  messages: ModelMessage[],
  systemPrompt: string,
  settings: CompactionSettings,
  retain?: (history: ReadonlySet<ModelMessage>) => ReadonlySet<ModelMessage>,
): PreparedCompaction | null {
  const previousSummary = getCompactionSummaryText(messages[0]) ?? undefined;
  const boundaryStart = previousSummary ? 1 : 0;
  if (boundaryStart >= messages.length) {
    return null;
  }

  const cutPoint = findCutPoint(messages, boundaryStart, settings.keepRecentTokens);
  const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptIndex;
  const rawHistory = messages.slice(boundaryStart, Math.max(boundaryStart, historyEnd));
  const rawTurnPrefix = cutPoint.isSplitTurn ? messages.slice(cutPoint.turnStartIndex, cutPoint.firstKeptIndex) : [];
  if (!rawHistory.length && !rawTurnPrefix.length) return null;
  // Dedup clones tool results. Decide retention by original identity first,
  // so a retained result neither leaks into nor shadows a summarized result.
  const retained = retain?.(new Set(rawHistory));
  const summarize = (m: ModelMessage) => !retained?.has(m);
  // Shared dedup state — second occurrence of a duplicate tool-result gets stubbed
  // even when the first occurrence is in the history slice and the second in the prefix.
  const dedupState = new Set<string>();
  const messagesToSummarize = dedupToolResultsWithState(rawHistory.filter(summarize), dedupState);
  const turnPrefixMessages = dedupToolResultsWithState(rawTurnPrefix.filter(summarize), dedupState);
  // keptMessages stay verbatim — they live in the active conversation, not the summarize prompt.
  const keptMessages = retained
    ? messages.filter((m, i) => i >= cutPoint.firstKeptIndex || retained.has(m))
    : messages.slice(cutPoint.firstKeptIndex);
  const tokensBefore = estimateConversationTokens(systemPrompt, messages);

  if (keptMessages.length === 0) {
    return null;
  }

  return {
    previousSummary,
    messagesToSummarize,
    turnPrefixMessages,
    keptMessages,
    firstKeptIndex: cutPoint.firstKeptIndex,
    isSplitTurn: cutPoint.isSplitTurn,
    tokensBefore,
    settings,
  };
}

export function relaxCompactionSettings(settings: CompactionSettings): CompactionSettings {
  return {
    ...settings,
    keepRecentTokens: Math.max(MIN_KEPT_TOKENS_ON_RETRY, Math.floor(settings.keepRecentTokens / 2)),
  };
}
