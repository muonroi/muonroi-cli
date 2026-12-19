/**
 * One job: rotate an over-full session (or one the router asked to rotate) into a
 * child session seeded with a compaction summary, so the turn continues on a small
 * context. Never for the orchestrator role; a failed rotation keeps the main session
 * and its history (logged). Moved from orchestrator.ts (Agent split phase 3).
 */

import { runAnchoredStateRoot } from "../flow/run-root.js";
import type { StreamChunk } from "../types/index";
import { updateLogContext } from "../utils/log-context.js";
import { logger } from "../utils/logger.js";
import { createCompactionSummaryMessage } from "./compaction";
import type { TurnHost } from "./turn-host.js";
import type { TurnRoute } from "./turn-routing.js";

export async function* rotateSessionIfNeeded(
  host: TurnHost,
  routeAction: TurnRoute["routeAction"],
  currentChars: number,
  threshold: number,
): AsyncGenerator<StreamChunk, void, unknown> {
  const shouldRotate =
    host.executionRole !== "orchestrator" && (currentChars > threshold || routeAction === "ROTATE_SESSION");

  if (shouldRotate && host.session && host.sessionStore) {
    logger.info("orchestrator", "Triggering silent session rotation", {
      parentSessionId: host.session.id,
      currentChars,
    });
    yield { type: "content", content: "\n⋯ Xoay vòng session ngầm để tối ưu hóa context (Anti-Mù active)...\n" };
    const parentSessionId = host.session.id;
    try {
      const path = await import("node:path");
      const flowDir = path.join(runAnchoredStateRoot(host.bash.getCwd()), ".muonroi-flow");
      const { deliberateCompact } = await import("../flow/compaction/index.js");
      const { getDatabase } = await import("../storage/db.js");
      const { appendCompaction, getNextMessageSequence } = await import("../storage/transcript.js");

      const cr = await deliberateCompact(flowDir, host.conversation.view(), "", 4096, host.modelId);
      if (!cr.summary.trim()) {
        throw new Error("Compaction returned an empty summary; retaining the main session and history");
      }

      const newSession = host.sessionStore.createSession(host.modelId, host.mode, host.bash.getCwd());
      const db = getDatabase();
      host.sessionStore.linkChild(newSession.id, parentSessionId, "rotation");

      const summaryMessage = createCompactionSummaryMessage(cr.summary);
      const nextSeq = getNextMessageSequence(newSession.id);
      appendCompaction(newSession.id, nextSeq, cr.summary, cr.tokensBeforeCompress);

      host.session = host.sessionStore.getRequiredSession(newSession.id);
      updateLogContext({ sessionId: newSession.id, parentSessionId });
      host.conversation.restore([summaryMessage], [null]);

      host.sessionStore.touchSession(newSession.id, host.bash.getCwd());
      logger.info("orchestrator", "Silent session rotation completed successfully", {
        parentSessionId,
        newSessionId: newSession.id,
        summaryLength: cr.summary.length,
        tokensBeforeCompress: cr.tokensBeforeCompress,
      });
    } catch (err) {
      logger.error("orchestrator", "silent session rotation failed", { error: err });
    }
  }
}
