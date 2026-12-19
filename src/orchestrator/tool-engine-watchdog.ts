// Provider watchdog of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): the time-to-first-byte
// re-prompt decision and the stall / no-progress watchdog armed before each
// streamText call. Moved verbatim from tool-engine.ts; locals that were shared
// with the rest of the turn are read through TurnState / AttemptState.
// Must not import tool-engine.ts or message-processor.ts.
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { logInteraction } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import { getFirstTokenTimeoutMs, getProviderProgressTimeoutMs, getProviderStallTimeoutMs } from "../utils/settings";
import { isInteractivePaused } from "./interactive-pause.js";
import { createStallWatchdog, shouldRepromptStall, stallRepromptBackoffMs } from "./stall-watchdog.js";
import { isToolActivityLive } from "./tool-activity.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";
import type { AttemptState, TurnState } from "./tool-engine-state.js";
import { combineAbortSignals } from "./tool-utils";
import { startPeriodicTurnProgressPing } from "./turn-progress.js";

/**
 * Builds the attempt's `planStallReprompt`: whether a fired stall watchdog should
 * re-prompt (re-issue the same request), returning the backoff ms or null.
 */
export function createPlanStallReprompt(
  turn: TurnState,
  attempt: AttemptState,
  cx: { deps: MessageProcessorDeps; signal: AbortSignal; maxStallRetries: number },
): () => number | null {
  const { deps, signal, maxStallRetries } = cx;
  // Decide whether a fired stall watchdog should re-prompt (re-issue the
  // same request) instead of falling through to rescue/error. Returns the
  // backoff ms to wait before re-issuing, or null to NOT re-prompt. Reads
  // the live per-attempt locals; safe to call only when stallTriggered.
  const planStallReprompt = (): number | null => {
    if (
      !shouldRepromptStall({
        stallTriggered: turn.stallTriggered,
        stallRetryCount: turn.stallRetryCount,
        maxStallRetries,
        chunksThisAttempt: attempt.chunksThisAttempt,
        assistantTextEmpty: attempt.assistantText.trim() === "",
        aborted: signal.aborted,
      })
    ) {
      return null;
    }
    turn.stallRetryCount++;
    const backoffMs = stallRepromptBackoffMs(turn.stallRetryCount);
    try {
      const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      _ar?.emitEvent({
        t: "event",
        kind: "stream-retry",
        attempt: turn.stallRetryCount,
        maxAttempts: maxStallRetries + 1,
        errorName: "TimeoutError",
        errorMessage: "provider-stall (no first byte) — re-prompting",
        nextDelayMs: backoffMs,
      });
      _ar?.emitEvent({
        t: "event",
        kind: "toast",
        level: "warning",
        text: `Model stalled — re-prompting (attempt ${turn.stallRetryCount}/${maxStallRetries})…`,
      });
    } catch (emitErr) {
      logger.error("orchestrator", "stall-reprompt telemetry failed", { error: emitErr });
    }
    try {
      if (deps.session) {
        logInteraction(deps.session.id, "stream_retry", {
          data: {
            attempt: turn.stallRetryCount,
            maxAttempts: maxStallRetries + 1,
            errorName: "provider-stall",
            errorMessage: "no first byte within stall timeout — re-prompted",
            nextDelayMs: backoffMs,
          },
        });
      }
    } catch (logErr) {
      logger.error("orchestrator", "stall-reprompt log failed", { error: logErr });
    }
    return backoffMs;
  };
  return planStallReprompt;
}

/** Arms the provider stall / no-progress watchdog for one streamText call. */
export function armProviderWatchdog(
  turn: TurnState,
  attempt: AttemptState,
  cx: { deps: MessageProcessorDeps; signal: AbortSignal; _topCallId: string },
): { stall: ReturnType<typeof createStallWatchdog>; providerSignal: AbortSignal } {
  const { deps, signal, _topCallId } = cx;
  // Silent-hang guard: abort the stream (and surface a toast in the
  // catch below) if the provider sends no chunk for too long. Re-armed
  // on every chunk via stall.pet(), so it never kills an actively
  // streaming call. Disposed when the stream ends or errors.
  turn.stallTriggered = false;
  // Second timer (progressTimeoutMs) is the no-forward-progress guard.
  // stall.pet() re-arms the any-activity timer on EVERY chunk — including
  // a reasoning model's reasoning-delta — so an endless chain-of-thought
  // keeps it alive and it never fires (observed live 2026-07-10: a
  // deepseek-v4-flash sub-SESSION churned reasoning 30+ min, 1.4M input
  // tokens, ZERO text/tool output; the 2-min stall watchdog never tripped).
  // The progress timer is reset ONLY by stall.petProgress() on real output
  // (text-delta / tool-call), aborting a runaway-reasoning loop while a
  // legitimately long reasoning burst that DOES emit output survives.
  const recordProviderStall = (kind: "idle" | "progress") => {
    turn.stallTriggered = true;
    attempt.toolActivityExpired = attempt.ownedToolActivities.size > 0;
    if (attempt.toolActivityExpired) {
      attempt.stallErrorMessage =
        "Tool execution exceeded its activity budget. The request was cancelled; review partial changes before retrying.";
    }
    const data = {
      kind,
      callId: _topCallId,
      model: turn.runtime.modelId,
      phase: attempt.toolActivityExpired ? "tool-execution" : "provider-stream",
      chunksThisAttempt: attempt.chunksThisAttempt,
      chunksThisStep: attempt.chunksThisStep,
    };
    breadcrumb("mainStream.provider.stall", { sessionId: deps.session?.id, ...data });
    logger.warn(
      "orchestrator",
      attempt.toolActivityExpired ? "Tool activity deadline fired" : "Provider stream deadline fired",
      data,
    );
    try {
      if (deps.session)
        logInteraction(deps.session.id, "error", {
          eventSubtype: attempt.toolActivityExpired ? "tool-stall" : "provider-stall",
          data,
        });
    } catch (err) {
      logger.error("orchestrator", "Failed to record provider stall", {
        error: err instanceof Error ? err.message : String(err),
        ...data,
      });
    }
  };
  const stall = createStallWatchdog(
    getProviderStallTimeoutMs(),
    () => recordProviderStall("idle"),
    {
      progressTimeoutMs: getProviderProgressTimeoutMs(),
      onProgressFire: () => {
        recordProviderStall("progress");
        console.error(
          `[tool-engine] stream aborted: no text/tool output for ${getProviderProgressTimeoutMs()}ms ` +
            `(runaway reasoning / no forward progress) model=${turn.runtime.modelId}`,
        );
      },
    },
    // Hold the stream open while a blocking `ask_user` card awaits a human.
    () => isInteractivePaused() || isToolActivityLive(Date.now(), attempt.ownedToolActivities),
  );
  // Round 5 (G8 HIGH #2): a request is now genuinely in flight, awaiting
  // its first byte. The single `pingTurnProgress()` above buys the
  // top-level turn watchdog exactly ONE more 120s idle window — a
  // provider slower than that to first token (measured: z.ai/glm-4.7,
  // `stream_start` landing 2m19s after a watchdog kill) is still raced
  // against and can lose even though `stall` above is the mechanism
  // actually responsible for judging this call dead. Keep re-pinging on
  // an interval for up to `getFirstTokenTimeoutMs()` (default 600s,
  // comfortably above `stall`'s own ceiling) so THAT dedicated,
  // re-promptable watchdog — not a race with the generic top-level one —
  // is what decides "alive but slow" vs. "actually hung". Stopped the
  // moment `stall` sees a chunk (pet()) or is torn down (dispose()): no
  // call site of either needs to change, so every existing exit path
  // (success, abort, error, the mid-loop continuation reusing this same
  // `stall`) is covered automatically. Round 6: the ceiling is now the
  // built-in `maxMs`/`onCeiling` on `startPeriodicTurnProgressPing`
  // itself (was hand-rolled here in round 5) — same behaviour, one less
  // bespoke timer to keep correct.
  const stopFirstTokenPing = startPeriodicTurnProgressPing({
    maxMs: getFirstTokenTimeoutMs(),
    onCeiling: () => {
      breadcrumb("pre-stream.mainStream.firstTokenCeiling", {
        sessionId: deps.session?.id,
        maxMs: getFirstTokenTimeoutMs(),
      });
    },
  });
  const _origStallPet = stall.pet.bind(stall);
  const _origStallDispose = stall.dispose.bind(stall);
  (stall as { pet: () => void }).pet = () => {
    stopFirstTokenPing();
    _origStallPet();
  };
  (stall as { dispose: () => void }).dispose = () => {
    stopFirstTokenPing();
    _origStallDispose();
  };
  attempt.disposeProviderWatchdog = () => {
    stall.dispose();
    breadcrumb("mainStream.provider.end", { sessionId: deps.session?.id, callId: _topCallId });
  };
  const providerSignal = combineAbortSignals(signal, stall.signal) ?? signal;
  return { stall, providerSignal };
}
