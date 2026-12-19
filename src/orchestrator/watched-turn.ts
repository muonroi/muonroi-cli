/**
 * One job: run one processor turn under the top-level turn watchdog. A helper's chunks
 * are filtered (its prose is evidence for main, its error becomes a warning), a
 * helper's transient failure is retried from the pre-turn snapshot, a helper's hard
 * failure returns control to main, and a watchdog kill is finalized
 * (turn-stall-finalize.ts). Returns the helper's failure, if any. Moved from
 * orchestrator.ts (Agent split phase 3).
 */

import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import type { ProcessMessageObserver } from "./agent-options";
import { isInteractivePaused } from "./interactive-pause.js";
import { MessageProcessor } from "./message-processor.js";
import type { SubSessionFork } from "./sub-session-fork.js";
import { isToolActivityLive } from "./tool-activity.js";
import { isTransientError } from "./transient-error.js";
import type { TurnHost, TurnImages, TurnOptions } from "./turn-host.js";
import { hasTurnProgressSince } from "./turn-progress.js";
import { finalizeStalledTurn } from "./turn-stall-finalize.js";

/** The turn watchdog (imported dynamically by the driver) and its limits. */
export interface TurnWatchdogKit {
  withTurnWatchdog: typeof import("./turn-watchdog.js").withTurnWatchdog;
  TurnStallError: typeof import("./turn-watchdog.js").TurnStallError;
  turnIdleMs: number;
  turnTotalMs: number;
}

export async function* runWatchedTurn(
  host: TurnHost,
  userMessage: string,
  observer: ProcessMessageObserver | undefined,
  images: TurnImages | undefined,
  turnOptions: TurnOptions | undefined,
  processor: MessageProcessor,
  fork: SubSessionFork,
  helperController: AbortController | null,
  isTopLevelTurn: boolean,
  watchdog: TurnWatchdogKit,
): AsyncGenerator<StreamChunk, string | undefined, unknown> {
  const { isSubSessionForked, subSessionId } = fork;
  const { withTurnWatchdog, TurnStallError, turnIdleMs, turnTotalMs } = watchdog;
  let helperFailure: string | undefined;
  let attempts = 0;
  const maxAttempts = 3;
  const conversationSnapshot = host.conversation.snapshot();

  while (attempts < maxAttempts) {
    try {
      attempts++;
      try {
        const stream = withTurnWatchdog(processor.run(userMessage, observer, images, turnOptions), {
          idleMs: turnIdleMs,
          totalMs: turnTotalMs,
          label: "assistant turn",
          // Hold the turn open while a human is answering a blocking card
          // OR while a tool call is still inside its own deadline. The idle
          // timer only resets on yielded chunks, so a single long tool call
          // is indistinguishable from a wedge without this — see
          // tool-activity.ts (session 708f0fc4ac8b).
          shouldSuppressFire: () => isInteractivePaused() || isToolActivityLive(),
          // Re-arm (once per fresh signal) when a request was issued to the
          // provider inside the window that just elapsed, so pre-stream setup,
          // retry backoff and the model's time-to-first-byte stop sharing a
          // single 120s budget. See turn-progress.ts.
          hasProgressSince: (sinceMs) => hasTurnProgressSince(sinceMs),
        });
        for await (const chunk of stream) {
          if (isSubSessionForked) {
            if (chunk.type === "error") {
              helperFailure = chunk.content ?? "Helper reported an error";
              yield { type: "toast", toastLevel: "warn", content: helperFailure };
              continue;
            }
            // Helper prose is evidence for main, not the user's final answer.
            if (["content", "reasoning", "structured_response", "done"].includes(chunk.type)) continue;
          }
          yield chunk;
        }
      } catch (stallErr) {
        // A hung turn is NOT a transient error — retrying it (below) would
        // just hang again. Abort, surface a toast, and terminate the turn.
        if (stallErr instanceof TurnStallError) {
          yield* finalizeStalledTurn(host, stallErr, isTopLevelTurn);
        } else {
          throw stallErr;
        }
      }
      break;
    } catch (err) {
      if (isSubSessionForked && isTransientError(err) && attempts < maxAttempts && subSessionId) {
        logger.warn("orchestrator", "Transient error in sub-session, retrying", {
          attempt: attempts,
          error: err,
        });
        yield {
          type: "content",
          content: `\n⚠️ Có lỗi mạng hoặc rate limit xảy ra trong sub-session (lần thử ${attempts}/${maxAttempts}). Đang thử lại...\n`,
        };
        host.conversation.restoreSnapshot(conversationSnapshot);
        processor = new MessageProcessor(host._buildMessageProcessorDeps());
      } else if (isSubSessionForked && !helperController?.signal.aborted) {
        helperFailure = err instanceof Error ? err.message : String(err);
        logger.error("orchestrator", "Helper failed; returning control to main", {
          subSessionId,
          error: helperFailure,
        });
        yield { type: "toast", toastLevel: "warn", content: helperFailure };
        break;
      } else {
        throw err;
      }
    }
  }
  return helperFailure;
}
