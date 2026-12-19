// One job: build a user turn's message pair (the persisted text with the
// one-shot cwd note, the model-facing enriched text with the raw input, plus
// image parts) and append it to the conversation once its write-ahead row has
// settled, tagging host-owned provenance first. Moved from
// MessageProcessor.run (message-processor.ts) unchanged.

import type { ModelMessage } from "ai";
import type { PipelineContext } from "../pil/types.js";
import { getNextMessageSequence, persistMessageWriteAhead } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";

/** The turn's user message: persisted vs model-facing text, and the message objects built from them. */
export interface UserMessagePair {
  readonly messageForDb: string;
  readonly messageForModel: string;
  readonly userModelMessage: ModelMessage;
  readonly userEnrichedMessage: ModelMessage;
}

/** Build the pair, consuming the one-shot cwd note. */
export function buildUserMessagePair(
  deps: MessageProcessorDeps,
  userMessage: string,
  enrichedMessage: string,
  pilCtx: PipelineContext,
  images: Array<{ path: string; mediaType: string; base64: string }> | undefined,
): UserMessagePair {
  // E4: prepend one-shot cwd note when setCwd() changed the working directory
  // mid-session. Clears after injection so only the first subsequent turn sees it.
  const cwdNote = deps.getPendingCwdNote();
  deps.setPendingCwdNote(null);
  const messageForDb = cwdNote ? `${cwdNote}\n\n${userMessage}` : userMessage;
  // Append raw input so the model can distinguish system enrichment from user's original text.
  const rawSuffix = pilCtx.raw && pilCtx.raw !== enrichedMessage ? `\n\n[Raw user input]\n${pilCtx.raw}` : "";
  const messageForModel = (cwdNote ? `${cwdNote}\n\n${enrichedMessage}` : enrichedMessage) + rawSuffix;

  let userModelMessage: ModelMessage;
  let userEnrichedMessage: ModelMessage;
  if (images?.length) {
    const partsDb: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [
      { type: "text", text: messageForDb },
    ];
    const partsModel: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [
      { type: "text", text: messageForModel },
    ];
    for (const img of images) {
      partsDb.push({ type: "image", image: img.base64, mediaType: img.mediaType });
      partsModel.push({ type: "image", image: img.base64, mediaType: img.mediaType });
    }
    userModelMessage = { role: "user", content: partsDb };
    userEnrichedMessage = { role: "user", content: partsModel };
  } else {
    userModelMessage = { role: "user", content: messageForDb };
    userEnrichedMessage = { role: "user", content: messageForModel };
  }
  return { messageForDb, messageForModel, userModelMessage, userEnrichedMessage };
}

/** Tag provenance, write the user row ahead, append it to the conversation; returns its seq (null = not persisted). */
export function commitUserMessage(
  deps: MessageProcessorDeps,
  userModelMessage: ModelMessage,
  userEnrichedMessage: ModelMessage,
  options: { retainModel?: boolean; internalActivity?: boolean } | undefined,
): number | null {
  // Provenance is host-owned, never inferred from user text. It hides only
  // the wake receipt in the TUI; both full prompts remain in main's context.
  if (options?.internalActivity) {
    for (const message of [userModelMessage, userEnrichedMessage]) {
      message.providerOptions = { ...message.providerOptions, muonroi: { internalActivity: true } };
    }
  }
  // Phase A5 — write-ahead the user row so `recordUsage` mid-stream can
  // attribute usage to a real `message_seq` instead of falling back to
  // NULL (or to the previous turn's assistant seq for a session that has
  // multi-turn history). The post-stream `appendCompletedTurn(...)` path
  // upserts the same row to `status='completed'` via the
  // `ON CONFLICT(session_id, seq) DO UPDATE` clause in `appendMessages`.
  let userWriteAheadSeq: number | null = null;
  if (deps.session) {
    try {
      const seq = getNextMessageSequence(deps.session.id);
      // A failed INSERT must not leave the seq set: appendCompletedTurn
      // would then treat the user row as persisted and write only the reply.
      if (persistMessageWriteAhead(deps.session.id, seq, "user", JSON.stringify(userModelMessage))) {
        userWriteAheadSeq = seq;
      }
    } catch (err) {
      // Fail-open: if seq lookup throws, fall back to the legacy NULL
      // path. The forensics anomaly returns but the turn proceeds.
      logger.error("orchestrator", `[message-processor] user message write-ahead failed: ${(err as Error).message}`, {
        sessionId: deps.session.id,
      });
      userWriteAheadSeq = null;
    }
  }
  // Appended once the write-ahead settled, so it carries its seq (null = not persisted).
  deps.conversation.append(userModelMessage, userWriteAheadSeq);
  return userWriteAheadSeq;
}
