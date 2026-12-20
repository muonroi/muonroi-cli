/**
 * One job: put finished background work (worker completions and messages, exited shells,
 * self-verify results) into main's transcript exactly once, and acknowledge to the registry
 * what a completed model turn actually processed. Moved from orchestrator.ts (Agent split
 * phase 4); the delivery watermark stays on the Agent, read and written through the host.
 */

import type { ModelMessage } from "ai";
import type { executeEventHooks } from "../hooks/index";
import type { NotificationHookInput } from "../hooks/types";
import { appendSystemMessage, loadRawTranscript } from "../storage/index.js";
import type { BashTool } from "../tools/bash";
import type { SessionInfo } from "../types/index";
import { delegationNoticeIdentity } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import { HOST_COMPACTION_STUB_PREFIX } from "./compaction-budget.js";
import type { ConversationState } from "./conversation-state.js";
import { type DelegationManager, withoutInlineResults } from "./delegations";
import type { IdealCoordinator } from "./ideal-coordinator.js";
import type { ExecutionRole } from "./orchestration-policy.js";
import { deferSessionCost, refreshDetachedSpend } from "./session-cost.js";
import { surfaceWorkerGrounding } from "./worker-grounding.js";

/** The Agent as delivery sees it: fields read (and the watermark written) at call time. */
export interface BackgroundDeliveryHost {
  readonly _helperParentSessionId: string | null;
  readonly session: SessionInfo | null;
  readonly conversation: ConversationState;
  readonly delegations: DelegationManager;
  readonly ownsSessionCost: boolean;
  readonly bash: BashTool;
  readonly ideal: IdealCoordinator;
  readonly executionRole: ExecutionRole;
  /** Delivery watermark at the start of the current model turn (see consumeNotificationsForTurn). */
  _turnVisibleDeliverySeq: number;
  /** Wall clock taken right after the turn's pre-stream consume; deliveries at or before it were in the prompt. */
  _turnDeliveryCutoff: string | undefined;
  restoreDelegationLedgerIfPending(): Promise<void>;
  fireHook(
    input: Parameters<typeof executeEventHooks>[0],
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof executeEventHooks>>>;
  consumeBackgroundNotifications(): Promise<string[]>;
}

export async function consumeBackgroundNotifications(host: BackgroundDeliveryHost): Promise<string[]> {
  // The manager's owner remains main while this Agent temporarily executes
  // a child. Leave notifications unclaimed until main's context is restored.
  if (host._helperParentSessionId && host.session?.id !== host._helperParentSessionId) return [];
  // Runs on every pre-stream turn and idle TUI tick, in main context only —
  // and before notices are appended, so both reflect the same registry read.
  await host.restoreDelegationLedgerIfPending();
  try {
    const persistNotification = (notification: { message: string; messageId?: string }) => {
      if (notification.messageId && !host.session)
        throw new Error("Worker message delivery requires a durable owner transcript; message remains pending.");
      const completionKey = delegationNoticeIdentity(notification.message);
      const matches = (m: { role: string; content: unknown }) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        (notification.messageId
          ? m.content.includes(`[worker-message:${notification.messageId}]`)
          : completionKey
            ? delegationNoticeIdentity(m.content) === completionKey
            : m.content === notification.message);
      const existing = host.conversation.view().findIndex(matches);
      let seq: number | null = null;
      if (host.session) {
        // The process can stop after SQLite commits but before the job claim
        // commits. Reuse that durable message on retry instead of duplicating it.
        const persisted = loadRawTranscript(host.session.id).some(matches);
        if (!persisted) seq = appendSystemMessage(host.session.id, notification.message);
      }
      const existingMessage = existing < 0 ? undefined : host.conversation.view()[existing];
      if (existing < 0) {
        host.conversation.append({ role: "system", content: notification.message }, seq);
      } else if (
        completionKey &&
        typeof existingMessage?.content === "string" &&
        existingMessage.content.includes(HOST_COMPACTION_STUB_PREFIX) &&
        !notification.message.includes(HOST_COMPACTION_STUB_PREFIX)
      ) {
        // No new row (seq null): the stub keeps its seq, as before.
        host.conversation.replaceAt(existing, { role: "system", content: notification.message }, seq ?? undefined);
      }
    };
    const delegationNotices = await host.delegations.consumeNotifications(persistNotification);
    // A finished detached job's spend is in the cost log once its notice is
    // here: re-read the session's detached total (off this turn's path).
    if (host.ownsSessionCost && delegationNotices.length > 0 && host.session) {
      const sessionId = host.session.id;
      deferSessionCost(() => refreshDetachedSpend(sessionId));
    }
    const { getSelfVerifyJobManager } = await import("../mcp/self-verify-runner.js");
    const processNotices = [
      ...(await host.bash.consumeExitNotifications()),
      ...getSelfVerifyJobManager().consumeCompletionNotices(),
    ].map((message) => ({ message }));
    const notifications = [...delegationNotices, ...processNotices];
    for (const notification of notifications) {
      if (!("id" in notification)) persistNotification(notification);
      // A worker result the host flagged (unsupported test/build claim, ungrounded
      // count / file:line) is shown to the user, not only to the orchestrator.
      surfaceWorkerGrounding(notification.message);

      const notifInput: NotificationHookInput = {
        hook_event_name: "Notification",
        message: notification.message,
        session_id: host.session?.id,
        cwd: host.bash.getCwd(),
      };
      host.fireHook(notifInput).catch((err) => {
        logger.warn("orchestrator", "Background notification hook failed", { error: String(err) });
      });
    }
    // The TUI displays these strings. The wake prompt references the full
    // versioned notices already persisted in the transcript above.
    // A worker the user stopped with /ideal abort is in the transcript too (the
    // model learns it was cancelled) but must not WAKE the model: the wake
    // prompt says "continue the task that was waiting on it", i.e. resume the
    // run the user just aborted. Measured: without this, /ideal abort was
    // followed by a 3-call wake turn (tests/harness/ideal-local-subcommands.spec.ts).
    const surfaced = notifications.filter((notification) => {
      const id = "id" in notification && typeof notification.id === "string" ? notification.id : null;
      if (id === null || !host.ideal.abortedIdealJobIds.has(id)) return true;
      host.ideal.abortedIdealJobIds.delete(id);
      return false;
    });
    return surfaced.map((notification) => withoutInlineResults(notification.message));
  } catch (err) {
    logger.error("orchestrator", "Background notification delivery failed", {
      sessionId: host.session?.id,
      error: String(err),
    });
    return [];
  }
}

/**
 * Pre-stream notification consume for a model turn. Every notice appended
 * here is in this turn's starting prompt, so it is "read" once the turn
 * completes. Mid-turn consumes (waitForDelegation) do not move the watermark:
 * the running stream never sees deps.messages (tool-engine onStepFinish note).
 */
export async function consumeNotificationsForTurn(host: BackgroundDeliveryHost): Promise<string[]> {
  const notices = await host.consumeBackgroundNotifications();
  host._turnVisibleDeliverySeq = host.delegations.currentDeliverySeq();
  host._turnDeliveryCutoff = new Date().toISOString();
  return notices;
}

/**
 * Host ACK of results a completed model turn processed (replaces the
 * model-called delegation_ack): full inline notices from this turn's prompt,
 * and full delegation_read results followed by a later assistant step.
 */
export function acknowledgeProcessedResults(host: BackgroundDeliveryHost, newMessages: readonly ModelMessage[]): void {
  if (
    host.executionRole !== "orchestrator" ||
    process.env.MUONROI_BACKGROUND_CHILD === "1" ||
    (host._helperParentSessionId && host.session?.id !== host._helperParentSessionId)
  )
    return;
  const lastAssistant = newMessages.map((m) => m.role).lastIndexOf("assistant");
  const readTexts: string[] = [];
  newMessages.slice(0, Math.max(0, lastAssistant)).forEach((message) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.toolName !== "delegation_read") continue;
      const output = part.output as { type?: string; value?: unknown } | undefined;
      readTexts.push(typeof output?.value === "string" ? output.value : JSON.stringify(output?.value ?? ""));
    }
  });
  void host.delegations
    .acknowledgeProcessed(host._turnVisibleDeliverySeq, readTexts, host._turnDeliveryCutoff)
    .then((acked) => {
      if (acked.length) logger.file("info", "orchestrator", "Host-acknowledged processed results", { acked });
    })
    .catch((err) => {
      logger.warn("orchestrator", "Host acknowledgement of processed results failed", { error: String(err) });
    });
}
