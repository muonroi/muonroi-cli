/**
 * One job: persist a turn's messages to the session transcript with the seqs the live
 * conversation keeps beside them, and read the session's transcript views (chat entries,
 * session tree, last todo list, snapshot). Moved from orchestrator.ts (Agent split phase 4);
 * the Agent's session is read and re-read through the host after every write.
 */

import type { ModelMessage } from "ai";
import {
  appendMessages,
  buildChatEntries,
  getLastTodoWriteArgs,
  getSessionChainInfos,
  getSessionTotalTokens,
  loadSessionChainTranscriptState,
  markMessageCompleted,
  type SessionStore,
  sessionUsedFlowWorkflow,
} from "../storage/index.js";
import type { SessionChainNode } from "../storage/transcript.js";
import type { BashTool } from "../tools/bash";
import { snapshotFromTodoWriteArgs } from "../tools/todo-write-snapshot.js";
import type { ChatEntry, SessionInfo, SessionSnapshot, TaskListSnapshot, WorkspaceInfo } from "../types/index";
import { logger } from "../utils/logger.js";
import type { ConversationState } from "./conversation-state.js";

/** The Agent's session state, read at call time; `session` is re-read after each write. */
export interface SessionTranscriptHost {
  session: SessionInfo | null;
  readonly sessionStore: SessionStore | null;
  readonly workspace: WorkspaceInfo | null;
  readonly conversation: ConversationState;
  readonly bash: BashTool;
}

export function getChatEntries(host: SessionTranscriptHost): ChatEntry[] {
  if (!host.session) return [];
  return buildChatEntries(host.session.id);
}

/**
 * The session tree this TUI currently hosts: the root conversation plus every
 * rotation / sub-agent descendant, with per-session metadata. Content from
 * these sessions is already merged into the transcript on resume; this exposes
 * WHICH sessions produced it so the rail can show the multi-session structure.
 */
export function getSessionTree(host: SessionTranscriptHost): SessionChainNode[] {
  if (!host.session) return [];
  try {
    return getSessionChainInfos(host.session.id);
  } catch (err) {
    logger.error("orchestrator", "getSessionTree failed", { message: (err as Error)?.message });
    return [];
  }
}

export function getLastTodoSnapshot(host: SessionTranscriptHost): TaskListSnapshot | null {
  if (!host.session) return null;

  // The FLOW checklist is parsed out of `.planning/PLAN.md` — a file owned by
  // the CWD, not by this conversation. Restoring it unconditionally pinned a
  // stale plan onto any resumed session opened in a repo that had ever run
  // FLOW, including chats that never wrote a single todo. Only this session's
  // own FLOW tool calls make that plan its checklist.
  try {
    if (sessionUsedFlowWorkflow(host.session.id)) {
      const { getTaskListSnapshotFromFlow } = require("../workflow/phase-sync.js");
      const flowSnap = getTaskListSnapshotFromFlow(host.bash?.getCwd() ?? process.cwd());
      if (flowSnap) return flowSnap;
    }
  } catch (err) {
    // Fail-open to the legacy todo_write args below — but say why, otherwise
    // a missing checklist looks like "the todos were lost".
    logger.error("orchestrator", "FLOW task-list restore failed; falling back to todo_write", {
      sessionId: host.session.id,
      message: (err as Error)?.message,
    });
  }

  const argsJson = getLastTodoWriteArgs(host.session.id);
  if (!argsJson) return null;
  return snapshotFromTodoWriteArgs(argsJson);
}

export function getSessionSnapshot(host: SessionTranscriptHost): SessionSnapshot | null {
  if (!host.session || !host.workspace) return null;
  return {
    workspace: host.workspace,
    session: host.session,
    messages: loadSessionChainTranscriptState(host.session.id).messages,
    entries: buildChatEntries(host.session.id),
    totalTokens: getSessionTotalTokens(host.session.id),
  };
}

export function discardAbortedTurn(host: SessionTranscriptHost, userMessage: ModelMessage): void {
  const idx = host.conversation.lastIndexOf(userMessage);
  if (idx >= 0) {
    // Keep the user message but add a stub assistant response so the
    // conversation remains valid for follow-up messages after ESC.
    const messages = host.conversation.view();
    const alreadyHasResponse = idx < messages.length - 1 && messages[idx + 1]?.role === "assistant";
    if (!alreadyHasResponse) {
      host.conversation.insertAt(idx + 1, { role: "assistant", content: "[Interrupted]" }, null);
    }
  }
}

/**
 * Persists mid-turn messages (steers) right away. When the user write-ahead
 * failed, the user row does not exist yet: appendCompletedTurn writes it with
 * the reply at turn end, so the DB order is steer, user, reply while memory
 * keeps user, steer, reply. Each seq still names its own row; only resume
 * order differs (pinned by conversation-seq-ownership.test.ts).
 */
export function appendMidTurnMessages(host: SessionTranscriptHost, newMessages: ModelMessage[]): void {
  if (newMessages.length === 0) return;
  if (!host.sessionStore || !host.session) {
    host.conversation.appendMany(newMessages);
    return;
  }
  const insertedSeqs = appendMessages(host.session.id, newMessages);
  host.conversation.appendMany(newMessages, insertedSeqs);
  host.sessionStore.touchSession(host.session.id, host.bash.getCwd());
  host.session = host.sessionStore.getRequiredSession(host.session.id);
}

export function appendCompletedTurn(
  host: SessionTranscriptHost,
  userMessage: ModelMessage,
  newMessages: ModelMessage[],
): void {
  if (newMessages.length === 0) return;

  const userIndex = host.conversation.lastIndexOf(userMessage);
  if (!host.sessionStore || !host.session) {
    host.conversation.appendMany(newMessages);
    return;
  }

  // Phase A5 — if the user message already has a persisted seq (set by
  // the write-ahead path), skip re-inserting it. The write-ahead row
  // will be upserted to status='completed' on the next `appendMessages`
  // call that sees it via ON CONFLICT, but here we only need to insert
  // the *new* assistant/tool messages so they get fresh sequence
  // numbers contiguous with the user row.
  const existingUserSeq = userIndex >= 0 ? host.conversation.seqAt(userIndex) : null;
  if (typeof existingUserSeq === "number") {
    // User row is already persisted (write-ahead). Insert only the new
    // assistant/tool messages so they get fresh sequence numbers
    // contiguous with the user row. Then flip the user row's status
    // from 'pending' to 'completed' so forensics + replay tooling can
    // tell the turn settled cleanly.
    const insertedSeqs = appendMessages(host.session.id, newMessages);
    markMessageCompleted(host.session.id, existingUserSeq);
    host.conversation.appendMany(newMessages, insertedSeqs);
    host.sessionStore.touchSession(host.session.id, host.bash.getCwd());
    host.session = host.sessionStore.getRequiredSession(host.session.id);
    return;
  }

  // No write-ahead row (it failed or was refused): the user row is written now,
  // AFTER any steer appendMidTurnMessages already persisted this turn.
  const insertedSeqs = appendMessages(host.session.id, [userMessage, ...newMessages]);
  if (userIndex >= 0) {
    host.conversation.setSeqAt(userIndex, insertedSeqs[0] ?? host.conversation.seqAt(userIndex));
  }
  host.conversation.appendMany(newMessages, insertedSeqs.slice(1));
  host.sessionStore.touchSession(host.session.id, host.bash.getCwd());
  host.session = host.sessionStore.getRequiredSession(host.session.id);
}
