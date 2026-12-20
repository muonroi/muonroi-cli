/**
 * One job: choose what a compaction summarizes and keeps — the cut point over the compaction
 * source, the protected evidence kept beside it, the scrub of stale ledgers and working-set
 * receipts, the checkpoint ledger the summary is reconciled with, and the original request the
 * rebuilt view re-states (moved from CompactionRunner.compactForContext).
 *
 * The live delegation ledger is read by the caller (ledger snapshot #1, after the proposer) and
 * passed in; the only effect here is the "nothing older than the kept tail" log.
 */

import type { ModelMessage } from "ai";
import { delegationNoticeIdentity } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import {
  type CompactionSettings,
  estimateConversationTokens,
  isOriginalRequestMessage,
  type PreparedCompaction,
  prepareCompaction,
  reconcileCheckpointSummary,
  retainOriginalUserRequest,
} from "./compaction";
import type { CompactionView } from "./compaction-view.js";
import type { CompactionSource } from "./compaction-working-set.js";
import { isDelegationLedgerMessage } from "./delegation-ledger.js";
import type { DelegationLedgerEntry } from "./delegations";

/** The chosen cut: what to summarize/keep, the verbatim tail before protections, the original request. */
export interface CompactionCut {
  readonly preparation: PreparedCompaction;
  /** The contiguous suffix the cut point chose (protection-kept messages are not in it). */
  readonly verbatimTail: Set<ModelMessage>;
  readonly originalRequest: ModelMessage | null;
}

/** Null when there is nothing older than the kept tail to summarize (compactForContext returns false). */
export function prepareCompactionCut(
  view: CompactionView,
  source: Extract<CompactionSource, { exit: false }>,
  delegationEntries: DelegationLedgerEntry[],
  system: string,
  settings: CompactionSettings,
  force: boolean,
): CompactionCut | null {
  const { working, pruningEnabled, workingReceipt, sourceMessages, isWorkingContextReceiptMessage } = source;
  const acknowledged = new Set(
    delegationEntries
      .filter((entry) => entry.acknowledged && entry.resultVersion)
      .map((entry) => `${entry.id}:${entry.resultVersion}`),
  );
  const keepCheckpointInput = (message: ModelMessage) =>
    !isOriginalRequestMessage(message) &&
    !(message.role === "system" && acknowledged.has(delegationNoticeIdentity(message.content) ?? ""));
  const compactableMessages = sourceMessages.filter(keepCheckpointInput);
  const preparation = prepareCompaction(compactableMessages, system, settings);
  if (!preparation) {
    logger.file("info", "orchestrator", "[compaction] nothing older than the kept tail to summarize", {
      // Key names avoid "token": the file logger redacts any key matching it.
      messages: sourceMessages.length,
      historyEst: estimateConversationTokens("", sourceMessages),
      keepRecentEst: settings.keepRecentTokens,
      force,
    });
    return null;
  }
  // The contiguous suffix the cut point chose — anything kept beyond it is
  // kept only by a protection, and is what enforceCompactionBudget shrinks first.
  const verbatimTail = new Set<ModelMessage>(preparation.keptMessages);
  if (pruningEnabled) {
    const protectedEvidence = working.retainedMessages(sourceMessages);
    const kept = new Set([...preparation.keptMessages, ...protectedEvidence]);
    preparation.messagesToSummarize = preparation.messagesToSummarize.filter((m) => !protectedEvidence.has(m));
    preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter((m) => !protectedEvidence.has(m));
    preparation.keptMessages = compactableMessages.filter((m) => kept.has(m));
  }
  // A ledger from an earlier compaction is a stale registry snapshot: never
  // feed it to the summarizer (it would launder old job state into the new
  // summary) and never keep it — a fresh one is re-emitted below.
  preparation.messagesToSummarize = preparation.messagesToSummarize.filter((m) => !isDelegationLedgerMessage(m));
  preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter((m) => !isDelegationLedgerMessage(m));
  preparation.keptMessages = preparation.keptMessages.filter((m) => !isDelegationLedgerMessage(m));
  // Same for working-set receipts: only the newest (`workingReceipt`, re-inserted
  // below) is authoritative. Session c2fda568be6b carried 41 stale receipts
  // (117,528 tokens) because each compaction added one and none was dropped.
  if (workingReceipt) {
    preparation.keptMessages = preparation.keptMessages.filter(
      (m) => m === workingReceipt || !isWorkingContextReceiptMessage(m),
    );
  }
  if (workingReceipt || delegationEntries.length) {
    const ledger = {
      workingRevision: workingReceipt ? working.snapshot().revision : undefined,
      hasDelegationLedger: delegationEntries.length > 0,
    };
    preparation.checkpointLedger = ledger;
    if (preparation.previousSummary)
      preparation.previousSummary = reconcileCheckpointSummary(preparation.previousSummary, ledger);
  }
  const originalRequest = retainOriginalUserRequest(view.conversation.view(), preparation.keptMessages);
  return { preparation, verbatimTail, originalRequest };
}
