/**
 * One job: start the /ideal product loop from inside a chat turn — when the router
 * judged the user asked for it (ENTER_IDEAL), or after the turn when the model called
 * the `enter_ideal` tool — streaming the loop into the same turn and failing open.
 * Moved from orchestrator.ts (Agent split phase 3).
 */

import { IDEAL_LOOP_DEFAULTS } from "../product-loop/loop-defaults.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { isIdealToolEntryEnabled } from "../workflow/flags.js";
import type { ProcessMessageObserver } from "./agent-options";
import type { TurnHost } from "./turn-host.js";

/**
 * The router's ENTER_IDEAL route: run the product loop for this turn. Returns true when
 * the loop took the turn; false (dispatch failed, logged) falls through to the ordinary turn.
 */
export async function* enterIdealFromRoute(
  host: TurnHost,
  userMessage: string,
  observer: ProcessMessageObserver | undefined,
): AsyncGenerator<StreamChunk, boolean, unknown> {
  logger.info("orchestrator", "ENTER_IDEAL route — dispatching product loop for this turn", {});
  try {
    yield {
      type: "toast",
      toastLevel: "info",
      content: "Đang vào chế độ /ideal để xây dựng những gì đã thảo luận...",
    };
    yield* host.runProductLoopV1(
      {
        subcommand: "start",
        idea: userMessage,
        flags: { ...IDEAL_LOOP_DEFAULTS },
      },
      { observer },
    );
    return true;
  } catch (err) {
    logger.error("orchestrator", "ENTER_IDEAL dispatch failed — falling back to normal turn", { error: err });
    // Fall through to the ordinary turn below (routeAction stays ENTER_IDEAL
    // but no branch consumes it beyond here, so it behaves like DIRECT_ANSWER).
  }
  return false;
}

/** After the turn: dispatch the product loop the `enter_ideal` tool asked for, once. */
export async function* dispatchPendingEnterIdeal(
  host: TurnHost,
  observer: ProcessMessageObserver | undefined,
): AsyncGenerator<StreamChunk, void, unknown> {
  // Feature B2 — post-turn dispatch of a pending `enter_ideal` request. The
  // enter_ideal tool ran during this turn's tool phase and recorded the idea;
  // now that the tool phase (and any sub-session absorb) is done, dispatch the
  // product loop and stream its chunks into the same turn output. Cleared first
  // so a dispatch failure or re-entrancy cannot loop. The conversation context
  // flows automatically via Feature A inside runProductLoopV1.
  const pendingEnterIdeal = host._pendingEnterIdeal;
  host._pendingEnterIdeal = null;
  if (pendingEnterIdeal && isIdealToolEntryEnabled()) {
    logger.info("orchestrator", "enter_ideal tool — dispatching product loop after turn", {});
    try {
      yield {
        type: "toast",
        toastLevel: "info",
        content: "Đang vào chế độ /ideal để xây dựng những gì đã thảo luận...",
      };
      yield* host.runProductLoopV1(
        {
          subcommand: "start",
          idea: pendingEnterIdeal.idea,
          flags: { ...IDEAL_LOOP_DEFAULTS },
        },
        { observer },
      );
    } catch (err) {
      logger.error("orchestrator", "enter_ideal dispatch failed", { error: err });
      yield { type: "toast", toastLevel: "warn", content: "Không thể vào /ideal — vui lòng chạy /ideal thủ công." };
    }
  }
}
