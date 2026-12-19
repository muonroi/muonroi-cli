/**
 * One job: sequence one user turn — admit it (yield the /ideal autopilot, reset the
 * plan-review allowance), route it, start /ideal or rotate the session when routed so,
 * fork the helper sub-session, run the watched turn, auto-commit, absorb the helper and
 * let main accept its evidence, then dispatch a pending /ideal entry. Each step lives in
 * its own module; this file keeps their order and the try/finally that guarantees the
 * absorb and the ownership release. Moved from `Agent.processMessageCore` in
 * orchestrator.ts (Agent split phase 3).
 */

import { getNextMessageSequence } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { isIdealNlEntryEnabled } from "../workflow/flags.js";
import type { ProcessMessageObserver } from "./agent-options";
import {
  AUTO_COMMIT_ATTRIBUTION,
  type AutoCommitResult,
  isAutoCommitEnabled,
  maybeAutoCommitTurn,
  snapshotDirtyPaths,
} from "./auto-commit.js";
import { acceptHelperEvidence } from "./helper-acceptance.js";
import { dispatchPendingEnterIdeal, enterIdealFromRoute } from "./ideal-turn-entry.js";
import { MessageProcessor } from "./message-processor.js";
import { rotateSessionIfNeeded } from "./session-rotation.js";
import { absorbSubSession, releaseHelperOwnership } from "./sub-session-absorb.js";
import { captureParentState, enterSubSession } from "./sub-session-fork.js";
import type { TurnHost, TurnImages, TurnOptions } from "./turn-host.js";
import { decideTurnRoute } from "./turn-routing.js";
import { runWatchedTurn, type TurnWatchdogKit } from "./watched-turn.js";

export async function* runUserTurn(
  host: TurnHost,
  userMessage: string,
  observer: ProcessMessageObserver | undefined,
  images: TurnImages | undefined,
  turnOptions: TurnOptions | undefined,
): AsyncGenerator<StreamChunk, void, unknown> {
  // The user always wins: a message they typed stops the /ideal autopilot. Host
  // turns (background wake, autopilot continuation) are not the user, and
  // `/ideal start|resume` own the autopilot they just armed.
  if (!turnOptions?.internalActivity && !turnOptions?.autopilotContinuation && !turnOptions?.idealAutopilotOwner)
    host.yieldIdealAutopilot("user_message");
  // A background wake / autopilot continuation is not new user authorization to
  // buy more reviews. Keep the same owner/cwd allowance across these host turns.
  if (!turnOptions?.internalActivity && !turnOptions?.autopilotContinuation) host._planReviewAllowance = undefined;
  else if (host._planReviewAllowance) host._planReviewAllowance.budget.stopRequested = false;
  const route = await decideTurnRoute(host, userMessage);
  const { currentChars, threshold, isMockMode, forceClassify, isTopLevelTurn } = route;
  let routeAction = route.routeAction;

  // Feature B1 — enter /ideal via natural language. When the router judged the
  // user EXPLICITLY asked to enter ideal/product-loop/build mode to build what
  // was discussed, dispatch the product loop for this turn and stream its chunks
  // into the current output. The conversation context flows automatically via
  // Feature A (runProductLoopV1 captures a recent-turns summary). Fail-open: on
  // any dispatch error, fall through to the ordinary turn so the user is never
  // stranded. Skipped when the flag is off (routes as a normal task instead).
  if (routeAction === "ENTER_IDEAL") {
    if (isIdealNlEntryEnabled()) {
      if (yield* enterIdealFromRoute(host, userMessage, observer)) return;
    } else {
      // Flag off — treat as an ordinary multi-step task so the intent isn't lost.
      routeAction = "SPAWN_SUB_SESSION";
    }
  }

  yield* rotateSessionIfNeeded(host, routeAction, currentChars, threshold);

  const parent = captureParentState(host);
  const fork = yield* enterSubSession(host, userMessage, routeAction, parent, isMockMode, forceClassify);
  const { isSubSessionForked, parentSessionId, subSessionId } = fork;

  let setup: Awaited<ReturnType<typeof prepareTurnRun>>;
  try {
    setup = await prepareTurnRun(host, isSubSessionForked, subSessionId);
  } catch (err) {
    // The fork already moved the Agent onto the child, and the try/finally below that
    // absorbs it has not started: restore the parent here, or the child's session,
    // model and conversation would stay on the Agent for every later turn. Without a
    // fork there is nothing to restore and the error just propagates.
    if (isSubSessionForked) {
      logger.error("orchestrator", "Turn setup failed after the sub-session fork; restoring the parent", {
        error: err,
      });
      try {
        await absorbSubSession(host, fork, parent, undefined, null, false, undefined);
      } finally {
        // absorbSubSession hands helper ownership back only after the parent restore
        // succeeds; this backstop mirrors the main path's finally (releaseHelperOwnership).
        releaseHelperOwnership(host, parent, false, null, () => {});
      }
    }
    throw err;
  }
  const { processor, preTurnFirstSeq, autoCommitOn, cwd, dirtyBefore, watchdog } = setup;
  // One controller owns helper execution AND main's acceptance step. Nested
  // processors must not clear it between those two parts of the same turn.
  const ownsHelperController = isSubSessionForked && !host.abortController;
  if (ownsHelperController) host.abortController = new AbortController();
  const helperController = isSubSessionForked ? host.abortController : null;
  const forwardHelperAbort = () => helperController?.abort(host.externalAbortContext?.reason());
  if (ownsHelperController && host.externalAbortContext) {
    if (host.externalAbortContext.signal.aborted) forwardHelperAbort();
    else host.externalAbortContext.signal.addEventListener("abort", forwardHelperAbort, { once: true });
  }
  let helperTurnSettled = false;
  let helperFailure: string | undefined;
  let helperReceipt: string | null = null;

  try {
    helperFailure = yield* runWatchedTurn(
      host,
      userMessage,
      observer,
      images,
      turnOptions,
      processor,
      fork,
      helperController,
      isTopLevelTurn,
      watchdog,
    );
    helperTurnSettled = true;

    if (autoCommitOn) {
      const auto = await maybeAutoCommitTurn({ cwd, dirtyBefore, userMessage }).catch((err) => {
        logger.error("orchestrator", "auto-commit unexpected failure", { error: err });
        return { committed: false } as AutoCommitResult;
      });
      if (auto.committed) {
        yield {
          type: "content",
          content: `\n✓ Auto-committed ${auto.fileCount} file(s) → ${auto.sha} (${AUTO_COMMIT_ATTRIBUTION})\n`,
        };
      } else if (auto.reason === "outside-run-root") {
        // A silently-skipped commit is exactly the "reported success for
        // something that did not happen" shape this repo exists to remove —
        // so a containment refusal is always visible, never just logged.
        yield {
          type: "content",
          content: `\n⚠ Auto-commit REFUSED — ${auto.detail ?? "commit target is outside this run's directory."}\n`,
        };
      }
    }
  } finally {
    try {
      helperReceipt = await absorbSubSession(
        host,
        fork,
        parent,
        preTurnFirstSeq,
        helperController,
        helperTurnSettled,
        helperFailure,
      );
      yield* acceptHelperEvidence(
        host,
        userMessage,
        observer,
        images,
        turnOptions,
        helperReceipt,
        helperTurnSettled,
        helperController,
        parentSessionId,
        watchdog,
      );
    } finally {
      releaseHelperOwnership(host, parent, ownsHelperController, helperController, forwardHelperAbort);
    }
  }

  yield* dispatchPendingEnterIdeal(host, observer);
}

/** What the watched run needs, prepared after the fork: every step here can throw. */
async function prepareTurnRun(host: TurnHost, isSubSessionForked: boolean, subSessionId: string | null) {
  const processor = new MessageProcessor(host._buildMessageProcessorDeps());
  // Persisted boundary for THIS helper turn. Sequence numbers survive the
  // compaction that can replace/shrink the conversation before handoff. They also
  // exclude earlier answers when a resumed child produces no new deliverable.
  const preTurnFirstSeq = isSubSessionForked && subSessionId ? getNextMessageSequence(subSessionId) : undefined;
  const autoCommitOn = host.executionRole !== "orchestrator" && isAutoCommitEnabled();
  const cwd = host.bash.getCwd();
  const dirtyBefore = autoCommitOn ? await snapshotDirtyPaths(cwd) : new Set<string>();

  // Top-level turn watchdog. The per-chunk stall watchdog only covers
  // streamText byte flow; it does NOT cover a turn generator that keeps the
  // socket open but never RETURNS after the model is done. Observed live:
  // xai/grok-composer-2.5-fast fires onFinish/llm-done (finishReason=stop) but
  // its stream generator never terminates, so processor.run() hangs, the UI's
  // `for await` never ends, finalizeActiveTurn never runs, and the TUI stays
  // frozen in the "processing" state (partial/raw markdown) until the next
  // message forces a new run. Mirrors the council-continuation guard (idle +
  // hard total). On fire we abort the turn and emit a terminal `done` so the
  // consumer finalizes cleanly instead of hanging forever. idleMs resets on
  // every yielded chunk, so long legitimate tool calls are safe; totalMs is a
  // hard ceiling (0 = disabled by default, since a big multi-tool turn is not a
  // hang). Env-overridable.
  const { withTurnWatchdog, TurnStallError } = await import("./turn-watchdog.js");
  const turnIdleMs = Number(process.env.MUONROI_TURN_IDLE_MS ?? 120_000);
  const turnTotalMs = Number(process.env.MUONROI_TURN_TOTAL_MS ?? 0);
  const watchdog: TurnWatchdogKit = { withTurnWatchdog, TurnStallError, turnIdleMs, turnTotalMs };
  return { processor, preTurnFirstSeq, autoCommitOn, cwd, dirtyBefore, watchdog };
}
