/**
 * One job: persist a compaction and rebuild the live view from it — the compaction row, the host
 * head (summary, fresh delegation ledger, working receipt, original request, tagged SessionStart,
 * pinned user messages) before the kept tail, the host budget pass that bounds the result, and the
 * durable shrink spec a reload applies (moved from CompactionRunner.compactForContext).
 *
 * Order kept from the unsplit method: throughSeq / seqsBefore / tailSeqs are read before
 * appendCompaction; then ledger snapshot #2, restore, budget pass, shrink spec. Everything up to
 * appendCompaction runs synchronously on call, in the caller's segment after billing.
 */

import type { ModelMessage } from "ai";
import { recordArtifact } from "../ee/artifact-cache.js";
import { appendCompaction, getNextMessageSequence, setLatestCompactionShrink } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import {
  type CompactionSettings,
  createCompactionSummaryMessage,
  extractUserContent,
  type PreparedCompaction,
} from "./compaction";
import {
  type CompactionBudgetResult,
  enforceCompactionBudget,
  type PersistedShrinkSpec,
  toSeqRanges,
} from "./compaction-budget.js";
import type { CompactionView } from "./compaction-view.js";
import { createDelegationLedgerMessage, formatDelegationLedger } from "./delegation-ledger.js";
import { reinjectTaggedSessionStartAcrossCompaction } from "./message-processor.js";

/** What the rebuild needs from the earlier phases. */
export interface CompactionRebuildInput {
  readonly summary: string;
  readonly preparation: PreparedCompaction;
  readonly keptSeqs: Array<number | null>;
  readonly firstKeptSeq: number;
  readonly verbatimTail: Set<ModelMessage>;
  readonly workingReceipt: ModelMessage | null;
  readonly originalRequest: ModelMessage | null;
  readonly system: string;
  readonly contextWindow: number;
  readonly settings: CompactionSettings;
}

/** Persist and rebuild; the caller has already checked `view.session`. Returns the budget pass result. */
export async function rebuildCompactedView(
  view: CompactionView,
  input: CompactionRebuildInput,
): Promise<CompactionBudgetResult> {
  const {
    summary,
    preparation,
    keptSeqs,
    firstKeptSeq,
    verbatimTail,
    workingReceipt,
    originalRequest,
    system,
    contextWindow,
    settings,
  } = input;
  // Highest seq the live view knew about; rows appended later (the working
  // receipt below, the next turns) are outside the persisted shrink spec.
  const throughSeq = getNextMessageSequence(view.session!.id) - 1;
  const seqsBeforeCompaction = view.conversation.seqs().filter((seq): seq is number => seq !== null);
  const tailSeqs = [...verbatimTail]
    .map((m) => view.conversation.seqAt(view.conversation.indexOf(m)))
    .filter((seq): seq is number => seq !== null);
  const persisted = appendCompaction(
    view.session!.id,
    firstKeptSeq,
    summary,
    preparation.tokensBefore,
    workingReceipt && typeof workingReceipt.content === "string" ? workingReceipt.content : undefined,
    { returnRetention: true },
  );

  // Re-inject pinned user messages that were about to be summarized away.
  // Pinned seqs that are still inside keptMessages don't need re-injection.
  const keptSeqSet = new Set(keptSeqs.filter((s): s is number => s !== null));
  const pinnedReinjections: ModelMessage[] = [];
  for (const seq of [...view._pinnedSeqs].sort((a, b) => a - b)) {
    if (keptSeqSet.has(seq)) continue;
    const idx = view.conversation.indexOfSeq(seq);
    if (idx < 0) {
      // Pinned seq no longer present (shouldn't happen, but stay defensive).
      view._pinnedSeqs.delete(seq);
      continue;
    }
    const original = view.conversation.view()[idx];
    if (!original || original.role !== "user") continue;
    const text = extractUserContent(original.content).trim();
    if (!text) continue;
    pinnedReinjections.push({
      role: "system",
      content: `[Pinned user message — kept verbatim across compaction]\n${text}`,
    });
  }

  // Round 3 (MEDIUM, G1-adjacent): the tagged SessionStart system message
  // (SESSION_START_SYSTEM_TAG — message-processor.ts) is NOT a "pinned
  // user message" — the mechanism just above only ever looks at
  // `role === "user"` — so compaction's kept-tail window had no reason to
  // preserve it. A tagged message that fell outside that window (the
  // ordinary case: it is injected once, at/near session start, so any
  // compaction far enough into a session summarizes it away like any
  // other old message) lost the exact tag string that is the ONLY thing
  // a later `--resume` can find-and-replace on — the resumed process then
  // injects a fresh briefing with no tagged copy left to replace, and the
  // round-2 G1 fix's own guarantee (exactly one tagged message) quietly
  // stopped holding for any session that had ever compacted. Carried
  // verbatim here, the same way a pinned user message is, right after the
  // compaction summary — see `reinjectTaggedSessionStartAcrossCompaction`'s
  // doc comment for the "already in the kept tail" no-duplicate case.
  const taggedSessionStartReinjection = reinjectTaggedSessionStartAcrossCompaction(
    view.conversation.view(),
    preparation.keptMessages,
  );

  // Host-carried live delegation state (session 4edc02516a92, compaction
  // id=343): placed right after the summary, independent of what the
  // summarizer chose to keep. See delegation-ledger.ts.
  const ledgerText = formatDelegationLedger(await view.loadCompactionDelegations());
  const delegationLedger = ledgerText ? createDelegationLedgerMessage(ledgerText) : null;

  // Only the working receipt has a persisted row in the head. Track its
  // actual seq so the next compaction can retire it when replacing it.
  const hostHead: ModelMessage[] = [
    createCompactionSummaryMessage(summary),
    ...(delegationLedger ? [delegationLedger] : []),
    ...(workingReceipt && !preparation.keptMessages.includes(workingReceipt) ? [workingReceipt] : []),
    ...(originalRequest ? [originalRequest] : []),
    ...(taggedSessionStartReinjection ? [taggedSessionStartReinjection] : []),
    ...pinnedReinjections,
  ];
  const rebuilt: Array<[ModelMessage, number | null]> = [
    ...hostHead.map((m): [ModelMessage, number | null] => [
      m,
      m === workingReceipt ? (persisted?.receiptSeq ?? null) : null,
    ]),
    ...preparation.keptMessages.map((m, i): [ModelMessage, number | null] => [m, keptSeqs[i] ?? null]),
  ];
  view.conversation.restore(
    rebuilt.map(([m]) => m),
    rebuilt.map(([, seq]) => seq),
  );

  // Size guarantee, independent of whether a summarizer worked: protections
  // choose which turns stay, never that their bulk stays (compaction-budget.ts
  // has the session c2fda568be6b evidence: 41 compactions, nearly all saved 0).
  const headCount = view.conversation.length - preparation.keptMessages.length;
  const windowRoom = contextWindow - settings.reserveTokens;
  const tailBudget = settings.keepRecentTokens * 3;
  const pinnedKept = new Set<ModelMessage>(
    view.conversation.view().filter((_, i) => {
      const seq = view.conversation.seqAt(i);
      return seq !== null && seq !== undefined && view._pinnedSeqs.has(seq);
    }),
  );
  const budget = enforceCompactionBudget(view.conversation.view(), {
    systemPrompt: system,
    softBudgetTokens: windowRoom > 0 ? Math.min(Math.floor(windowRoom * 0.5), tailBudget) : tailBudget,
    hardBudgetTokens: windowRoom > 0 ? Math.floor(windowRoom * 0.8) : 0,
    headCount,
    tail: verbatimTail,
    neverDrop: pinnedKept,
    persistArtifact: (toolCallId, toolName, fullContent) => recordArtifact(toolCallId, toolName, fullContent),
  });
  if (budget.level > 0) {
    view.conversation.rebuild(budget.messages, budget.sourceIndices);
    logger.file("info", "orchestrator", "[compaction] host budget pass shrank retained history", {
      level: budget.level,
      tokensBefore: budget.tokensBefore,
      tokensAfter: budget.tokensAfter,
      stubbedToolResults: budget.stubbedToolResults,
      strippedReasoningParts: budget.strippedReasoningParts,
      truncatedTexts: budget.truncatedTexts,
      droppedMessages: budget.droppedMessages,
    });
  }

  // Make the retained set durable. appendCompaction persisted only
  // first_kept_seq, so a reload brought back every row from there on
  // (c2fda568be6b: first_kept_seq stuck at 23, history re-inflated to 988k
  // tokens). The spec records which rows this view no longer holds and which
  // level of shrink applied; the canonical message rows stay untouched.
  try {
    const retainedSeqs = new Set(view.conversation.seqs().filter((seq): seq is number => seq !== null));
    const droppedSeqs = seqsBeforeCompaction
      .concat(persisted?.previousDroppedSeqs ?? [])
      .filter((seq) => seq >= firstKeptSeq && !retainedSeqs.has(seq) && !view._pinnedSeqs.has(seq));
    if (budget.level > 0 || droppedSeqs.length > 0) {
      const currentTurnIndex = view.conversation
        .view()
        .map((m) => m.role)
        .lastIndexOf("user");
      const currentTurnSeqs = view.conversation
        .seqs()
        .slice(Math.max(0, currentTurnIndex))
        .filter((seq): seq is number => seq !== null);
      const spec: PersistedShrinkSpec = {
        v: 1,
        throughSeq,
        level: budget.level,
        tailFromSeq: tailSeqs.length ? Math.min(...tailSeqs) : null,
        currentTurnFromSeq: currentTurnSeqs.length ? Math.min(...currentTurnSeqs) : throughSeq + 1,
        droppedRanges: toSeqRanges(droppedSeqs),
      };
      setLatestCompactionShrink(view.session!.id, spec);
    }
  } catch (err) {
    // The live view is already bounded; only the reload loses the shrink.
    logger.warn("orchestrator", "[compaction] persisting the retained-set spec failed; reload will re-inflate", {
      sessionId: view.session!.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return budget;
}
