/**
 * One job: run main's own turn that accepts or rejects the helper's evidence, once the
 * helper settled, its receipt reached main and main owns the session again. A watchdog
 * kill is finalized (turn-stall-finalize.ts); any other failure propagates. Moved from
 * orchestrator.ts (Agent split phase 3).
 */

import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import type { ProcessMessageObserver } from "./agent-options";
import { isInteractivePaused } from "./interactive-pause.js";
import { MessageProcessor } from "./message-processor.js";
import { isToolActivityLive } from "./tool-activity.js";
import type { TurnHost, TurnImages, TurnOptions } from "./turn-host.js";
import { hasTurnProgressSince } from "./turn-progress.js";
import { finalizeStalledAcceptance } from "./turn-stall-finalize.js";
import type { TurnWatchdogKit } from "./watched-turn.js";

export async function* acceptHelperEvidence(
  host: TurnHost,
  userMessage: string,
  observer: ProcessMessageObserver | undefined,
  images: TurnImages | undefined,
  turnOptions: TurnOptions | undefined,
  helperReceipt: string | null,
  helperTurnSettled: boolean,
  helperController: AbortController | null,
  parentSessionId: string | null,
  watchdog: TurnWatchdogKit,
): AsyncGenerator<StreamChunk, void, unknown> {
  const { withTurnWatchdog, TurnStallError, turnIdleMs, turnTotalMs } = watchdog;
  if (helperReceipt && helperTurnSettled && !helperController?.signal.aborted && host.session?.id === parentSessionId) {
    yield { type: "toast", toastLevel: "info", content: "Main đang đánh giá kết quả từ helper..." };
    const mainProcessor = new MessageProcessor(host._buildMessageProcessorDeps());
    try {
      yield* withTurnWatchdog(mainProcessor.run(userMessage, observer, images, { retainModel: true, ...turnOptions }), {
        idleMs: turnIdleMs,
        totalMs: turnTotalMs,
        label: "main acceptance turn",
        shouldSuppressFire: () => isInteractivePaused() || isToolActivityLive(),
        hasProgressSince: (sinceMs) => hasTurnProgressSince(sinceMs),
      });
    } catch (err) {
      logger.error("orchestrator", "Main helper acceptance failed", { parentSessionId, error: String(err) });
      if (err instanceof TurnStallError) {
        yield* finalizeStalledAcceptance(host, err, helperController);
      } else {
        throw err;
      }
    }
  }
}
