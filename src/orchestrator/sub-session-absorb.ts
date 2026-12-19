/**
 * One job: end a helper sub-session's turn — restore the parent exactly (session,
 * model, log context, cwd, conversation, delegation ledger, helper ownership) and,
 * when the helper settled without an abort, persist its receipt into the parent so
 * main can accept or reject the evidence. Moved from orchestrator.ts (Agent split
 * phase 3).
 */

import type { ModelMessage } from "ai";
import { appendMessages } from "../storage/index.js";
import { updateLogContext } from "../utils/log-context.js";
import { logger } from "../utils/logger.js";
import { buildHelperReceipt } from "./helper-receipt.js";
import { salvageSubSessionOutput } from "./salvage-sub-session-output.js";
import type { ParentSnapshot, SubSessionFork } from "./sub-session-fork.js";
import type { TurnHost } from "./turn-host.js";

/** Restore the parent after the helper's turn; returns the receipt main must judge, or null. */
export async function absorbSubSession(
  host: TurnHost,
  fork: SubSessionFork,
  parent: ParentSnapshot,
  preTurnFirstSeq: number | undefined,
  helperController: AbortController | null,
  helperTurnSettled: boolean,
  helperFailure: string | undefined,
): Promise<string | null> {
  const { isSubSessionForked, parentSessionId, subSessionId, parentCarriedDelegationLedger } = fork;
  const { parentCwdAtFork, previousHelperOwner, previousLogParent, previousHelperCwd } = parent;
  let helperReceipt: string | null = null;
  if (isSubSessionForked && parentSessionId && host.sessionStore) {
    try {
      const { loadTranscriptState } = await import("../storage/transcript.js");

      // Restore parent session
      host.session = host.sessionStore.getRequiredSession(parentSessionId);
      // Round 9 (HR8): `this.modelId` may have been switched to
      // `subAgentModel` for the child's own turn (see the fork branch
      // above) — restore it to the PARENT's own model so the main
      // session's NEXT turn keeps running on `model`, never leaking the
      // sub-agent override past the sub-session's lifetime.
      host.modelId = host.session.model;
      updateLogContext({ sessionId: parentSessionId, parentSessionId: previousLogParent, model: host.modelId });
      // Round 9 (G13): restore the cwd the PARENT actually had before
      // the fork — undoes whatever `cd` the child ran, so the child's
      // tool-cwd changes never leak into the parent's next turn (see
      // `parentCwdAtFork`'s doc comment above). Best-effort: a path that
      // no longer exists (rare — the child deleted its own cwd) must not
      // block absorbing the child's output, so this never throws past
      // the finally's own try/catch either way.
      try {
        host.bash.setCwd(parentCwdAtFork);
      } catch (cwdErr) {
        logger.warn("orchestrator", "Failed to restore parent cwd after sub-session absorb", {
          parentCwdAtFork,
          error: cwdErr instanceof Error ? cwdErr.message : String(cwdErr),
        });
      }

      const parentState = loadTranscriptState(parentSessionId);
      host.conversation.restore(parentState.messages, parentState.seqs);
      // Re-arm only when main carried one: a ledger appearing where none
      // was would shift main's whole cached message prefix.
      if (parentCarriedDelegationLedger) host._delegationLedgerRestorePending = true;

      host._helperParentSessionId = previousHelperOwner;
      host._helperParentCwd = previousHelperCwd;
      // Restore ownership before attempting a child transcript read:
      // a failed read must not strand the UI on the helper context.
      const childState = loadTranscriptState(subSessionId!);
      const finalMessages = salvageSubSessionOutput(childState.messages, {
        firstSeq: preTurnFirstSeq!,
        messageSeqs: childState.seqs,
      });
      if (helperTurnSettled && !helperController?.signal.aborted) {
        helperReceipt = buildHelperReceipt(subSessionId!, finalMessages, helperFailure);
        const receiptMessage: ModelMessage = { role: "system", content: helperReceipt };
        const receiptSeqs = appendMessages(parentSessionId, [receiptMessage]);
        host.conversation.appendMany([receiptMessage], receiptSeqs);
        // Child reads become owner delivery only once their evidence has
        // actually been persisted into main's receipt. An interrupted
        // helper must not consume the owner's only completion notice.
        for (const message of finalMessages) {
          if (message.role !== "tool" || !Array.isArray(message.content)) continue;
          for (const result of message.content) {
            if (result.type !== "tool-result" || result.toolName !== "delegation_read" || result.output.type !== "text")
              continue;
            const jobId = result.output.value.match(/^jobId=([^\r\n]+)/)?.[1];
            if (jobId) await host.delegations.read(jobId, true, "notice");
          }
        }
        logger.info("orchestrator", "Returned helper evidence to main for acceptance", {
          parentSessionId,
          subSessionId,
          absorbedMessagesCount: finalMessages.length,
        });
      }
    } catch (err) {
      logger.error("orchestrator", "Failed to absorb sub-session final summary", { error: err });
    }
  }
  return helperReceipt;
}

/** Hand helper ownership back to the parent and release the controller this turn created. */
export function releaseHelperOwnership(
  host: TurnHost,
  parent: ParentSnapshot,
  ownsHelperController: boolean,
  helperController: AbortController | null,
  forwardHelperAbort: () => void,
): void {
  const { previousHelperOwner, previousHelperCwd } = parent;
  host._helperParentSessionId = previousHelperOwner;
  host._helperParentCwd = previousHelperCwd;
  if (ownsHelperController) {
    host.externalAbortContext?.signal.removeEventListener("abort", forwardHelperAbort);
    if (host.abortController === helperController) host.abortController = null;
  }
}
