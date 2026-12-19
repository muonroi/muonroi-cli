/**
 * One job: turn a watchdog kill into the same durable artifacts a crashed turn leaves —
 * abort the hung turn, hand its unanswered steers back, write the `error` interaction
 * row, flip the pending user row, and end the stream with `error` + `done`. Two
 * finalizers, kept apart because they differ: the assistant (or helper) turn, and
 * main's acceptance turn. Moved from orchestrator.ts (Agent split phase 3).
 */

import { getLastOpenPhase } from "../council/crash-breadcrumb.js";
import { logInteraction, markLatestPendingMessageErrored } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import type { TurnHost } from "./turn-host.js";
import type { TurnStallError } from "./turn-watchdog.js";

/** The assistant turn (or the helper's) was killed by the top-level watchdog. */
export async function* finalizeStalledTurn(
  host: TurnHost,
  stallErr: TurnStallError,
  isTopLevelTurn: boolean,
): AsyncGenerator<StreamChunk, void, unknown> {
  logger.warn("orchestrator", "Top-level turn watchdog fired — finalizing turn", {
    kind: stallErr.kind,
    message: stallErr.message,
  });
  const killedController = host.abortController;
  killedController?.abort(new DOMException(stallErr.message, "TimeoutError"));
  // The killed turn's own `finally` is what normally clears the controller, but
  // it only runs once the hung provider call settles — and a call that ignores
  // the abort never does. Left in place, the aborted controller made every
  // later `processMessage` throw in its routing preamble (session
  // 7f24048ad75d: 21 typed messages, no turn). A top-level turn releases it
  // here; the killed run's finally compares identity, so it stays harmless.
  if (isTopLevelTurn && killedController && host.abortController === killedController) {
    host.abortController = null;
  }
  // Messages typed during the killed request were drained into it and never
  // answered. Hand them back to the host to re-queue; with no host hook say so.
  const unanswered = host._steersInFlight;
  host._steersInFlight = [];
  let unansweredNotice = "";
  if (unanswered.length > 0) {
    let handedBack = false;
    try {
      if (host.steerRestore) {
        host.steerRestore(unanswered);
        handedBack = true;
      }
    } catch (restoreErr) {
      logger.error("orchestrator", "steer hand-back after watchdog kill failed", {
        error: (restoreErr as Error)?.message,
        count: unanswered.length,
      });
    }
    if (!handedBack) {
      unansweredNotice = ` Not answered: ${unanswered.map((t) => JSON.stringify(t.slice(0, 120))).join(", ")}.`;
    }
  }
  // A watchdog kill must leave the SAME three artifacts a thrown
  // provider error leaves (tool-engine.ts error path) — otherwise it
  // ends the turn more quietly than a crash and the whole failure is
  // invisible: session 1096fc59144c lost two glm-4.7 turns with zero
  // `error` rows, zero transcript entries and both user rows stuck at
  // `status='pending'`, so the screen was simply blank and the DB
  // could not distinguish it from a turn that never ran.
  //   1. a durable `error` interaction_log row (forensics),
  //   2. the write-ahead user row flipped off `pending`,
  //   3. an `error` chunk, not a toast — the UI folds `error` content
  //      into the transcript, while a toast auto-dismisses.
  const stallMessage = `Turn ended by watchdog: ${stallErr.message}${unansweredNotice}`;
  // Attribute the hang to the phase that STARTED without a closing
  // breadcrumb — see the `preStreamPhase` helper in
  // message-processor.ts and the coarse "pre-stream.toolEngine"
  // pair in tool-engine.ts. Scoped to THIS turn's session id:
  // `getLastOpenPhase` tracks open phases per session, so a
  // concurrent nested run (a forked sub-session, an `/ideal`
  // sprint) can no longer shadow the run that actually hung. A
  // session with nothing open yields null — the honest answer, and
  // still far better than the prior "no evidence at all" state
  // (session 1e9db4d68da0: a watchdog kill with zero
  // interaction_logs / call_accounting rows anywhere in the
  // 120s window).
  let lastOpenPhase: string | null = null;
  try {
    lastOpenPhase = getLastOpenPhase(host.session?.id);
  } catch (breadcrumbErr) {
    logger.error("orchestrator", "watchdog lastPhase lookup failed", {
      error: (breadcrumbErr as Error)?.message,
    });
  }
  if (host.session) {
    try {
      logInteraction(host.session.id, "error", {
        eventSubtype: "watchdog",
        data: { message: stallMessage.slice(0, 200), kind: stallErr.kind, lastPhase: lastOpenPhase },
      });
    } catch (logErr) {
      logger.error("orchestrator", "watchdog error-log failed", { error: logErr });
    }
    try {
      // No-op when the inner path already salvaged + finalized the
      // row (the UPDATE is scoped to status='pending').
      markLatestPendingMessageErrored(host.session.id);
    } catch (markErr) {
      logger.error("orchestrator", "watchdog pending-message mark failed", { error: markErr });
    }
  }
  yield { type: "error", content: stallMessage, isAuthError: false, isWatchdogStall: true };
  yield { type: "done" };
}

/** Main's acceptance turn was killed by the top-level watchdog. */
export async function* finalizeStalledAcceptance(
  host: TurnHost,
  err: TurnStallError,
  helperController: AbortController | null,
): AsyncGenerator<StreamChunk, void, unknown> {
  helperController?.abort(new DOMException(err.message, "TimeoutError"));
  if (host.session) {
    logInteraction(host.session.id, "error", {
      eventSubtype: "watchdog",
      data: { message: err.message, phase: "main-acceptance" },
    });
    markLatestPendingMessageErrored(host.session.id);
  }
  yield {
    type: "error",
    content: `Turn ended by watchdog: ${err.message}`,
    isAuthError: false,
    isWatchdogStall: true,
  };
  yield { type: "done" };
}
