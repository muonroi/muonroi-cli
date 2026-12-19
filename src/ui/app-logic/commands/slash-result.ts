/**
 * commands/slash-result.ts — one job: apply the sentinel result a slash-registry command returned
 * when it asks the UI to act: __COMPACT__ (deliberate compaction), __EXPAND__ / __EXPAND_JSON__ (restore
 * pre-compaction history), __CLEAR__, and the pin sentinels (__PIN_LAST__, __PIN_SEQ__, __UNPIN_SEQ__,
 * __PINS_LIST__). Resolves to PASS for any other result; the dispatch's own .catch/.finally stay with the
 * dispatcher.
 */
import * as path from "node:path";
import type { Dispatch, SetStateAction } from "react";
import { PASS } from "../keys/pass.js";
import { buildAssistantEntry } from "../../utils/format.js";
import { groupToolEntries } from "../../utils/group-tool-entries.js";
import { deliberateCompact } from "../../../flow/compaction/index.js";
import { type CompactProgress, stageProgress } from "../../../flow/compaction/progress.js";
import { createCompactionSummaryMessage } from "../../../orchestrator/compaction.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { appendCompaction, getNextMessageSequence, revertLatestCompaction } from "../../../storage/index.js";
import type { ChatEntry } from "../../../types/index";
import { logger } from "../../../utils/logger.js";

export interface SlashResultCtx {
  agent: Agent;
  model: string;
  setCompactRun: Dispatch<SetStateAction<{ progress: CompactProgress; startedAt: number } | null>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
}

export async function applySlashResultSentinel(result: string, ctx: SlashResultCtx): Promise<typeof PASS | undefined> {
  const { agent, model, setCompactRun, setMessages } = ctx;
  if (result.startsWith("__COMPACT__")) {
    const match = result.match(/Instructions:\s*(.+)/);
    const instructions = match ? match[1].trim() : "";
    const flowDir = path.join(agent.getCwd(), ".muonroi-flow");
    const startedAt = Date.now();
    setCompactRun({ progress: stageProgress("artifacts"), startedAt });
    try {
      const cr = await deliberateCompact(flowDir, agent.getMessages(), "", 4096, model, instructions, (p) =>
        setCompactRun((prev) => (prev ? { ...prev, progress: p } : prev)),
      );
      const sessionId = agent.getSessionId();
      if (sessionId) {
        const nextSeq = getNextMessageSequence(sessionId);
        appendCompaction(sessionId, nextSeq, cr.summary, cr.tokensBeforeCompress);
      }
      const summaryMsg = createCompactionSummaryMessage(cr.summary);
      agent.setMessages([summaryMsg]);
      await agent.carryDelegationLedgerAfterCompaction();
      setMessages(groupToolEntries(agent.getChatEntries()));
      setMessages((prev) => [
        ...prev,
        buildAssistantEntry(
          `Compaction: ${cr.decisionsExtracted} decisions extracted, ${cr.tokensBeforeCompress} → ${cr.tokensAfterCompress} tokens.\nSnapshot: ${cr.historyPath}`,
        ),
      ]);
    } catch (e: unknown) {
      setMessages((prev) => [...prev, buildAssistantEntry(`Compaction failed: ${e}`)]);
    } finally {
      setCompactRun(null);
    }
    return;
  }

  if (result.startsWith("__EXPAND__") || result.startsWith("__EXPAND_JSON__")) {
    const sessionId = agent.getSessionId();
    if (result.startsWith("__EXPAND_JSON__")) {
      try {
        const lines = result.split("\n");
        const jsonStr = lines[1]!;
        const restoredMessages = JSON.parse(jsonStr);
        if (sessionId) {
          revertLatestCompaction(sessionId);
        }
        agent.setMessages(restoredMessages);
        // The restored pre-compaction history may carry a stale ledger snapshot; replace it
        // with the live registry state (same contract as /compact).
        await agent.carryDelegationLedgerAfterCompaction();
        setMessages(groupToolEntries(agent.getChatEntries()));
        const text = lines.slice(2).join("\n");
        setMessages((prev) => [...prev, buildAssistantEntry(text)]);
        return;
      } catch (e) {
        // Fall through to the plain-text restore below.
        logger.warn("ui", "[/expand] JSON history restore failed; showing plain-text context", {
          sessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    const content = result.replace(/^__EXPAND__\n[^\n]*\n?/, "");
    setMessages((prev) => [...prev, buildAssistantEntry(`Restored session context:\n${content}`)]);
    return;
  }

  if (result.startsWith("__CLEAR__")) {
    const summary = result.replace(/^__CLEAR__\n/, "");
    agent.clearHistory();
    setMessages([buildAssistantEntry(`Session cleared and relocked.\n\n${summary}`)]);
    return;
  }

  if (result === "__PIN_LAST__") {
    const seq = agent.pinLastUserMessage();
    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(
        seq === null ? "No user message to pin." : `Pinned user message (seq=${seq}). It will survive compaction.`,
        { local: true },
      ),
    ]);
    return;
  }
  if (result.startsWith("__PIN_SEQ__")) {
    const seq = Number.parseInt(result.split("\n")[1] ?? "", 10);
    const ok = Number.isFinite(seq) && agent.pinMessageBySeq(seq);
    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(
        ok ? `Pinned message seq=${seq}.` : `Could not pin seq=${seq} (not found or not a user message).`,
        { local: true },
      ),
    ]);
    return;
  }
  if (result.startsWith("__UNPIN_SEQ__")) {
    const seq = Number.parseInt(result.split("\n")[1] ?? "", 10);
    const ok = Number.isFinite(seq) && agent.unpinMessageBySeq(seq);
    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(ok ? `Unpinned seq=${seq}.` : `seq=${seq} was not pinned.`, { local: true }),
    ]);
    return;
  }
  if (result === "__PINS_LIST__") {
    const seqs = agent.getPinnedSeqs();
    setMessages((prev) => [
      ...prev,
      buildAssistantEntry(seqs.length === 0 ? "No pinned messages." : `Pinned seqs: ${seqs.join(", ")}`, {
        local: true,
      }),
    ]);
    return;
  }
  return PASS;
}
