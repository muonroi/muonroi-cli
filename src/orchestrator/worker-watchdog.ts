// worker-watchdog.ts — one job: arm the guards that abort a worker's stream call: the provider
// stall + no-progress timers, the parent turn's liveness ping, and the failing-tool-loop guard.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { getFirstTokenTimeoutMs, getProviderProgressTimeoutMs, getProviderStallTimeoutMs } from "../utils/settings";
import { isInteractivePaused } from "./interactive-pause.js";
import { createStallWatchdog, createToolFailureLoopDetector } from "./stall-watchdog.js";
import { isToolActivityLive } from "./tool-activity.js";
import { pingTurnProgress, startPeriodicTurnProgressPing } from "./turn-progress.js";
import type { WorkerCallEnv, WorkerCallState } from "./worker-call-state.js";

export interface WorkerWatchdog {
  /** Stall + progress timers; `pet()` also pings the parent turn and stops the first-token ping. */
  stall: ReturnType<typeof createStallWatchdog>;
  failureLoopDetector: ReturnType<typeof createToolFailureLoopDetector>;
  /** Aborts the stream when the failing-tool-loop guard (or a permission refusal) ends the call. */
  failureLoopController: AbortController;
}

/** Arms the timers now: call it where the stream call starts. Both timers set `st.stallTriggered`. */
export function armWorkerWatchdog(env: WorkerCallEnv, st: WorkerCallState): WorkerWatchdog {
  const { deps, childRuntime, ownedToolActivities } = env;
  // Silent-hang guard — mirror the top-level loop (message-processor.ts).
  // A sub-agent provider connection can accept the request but never send a
  // chunk (overloaded/stalled backend); `streamText` has no time-to-first-
  // byte timeout, so the drain loop below would block forever with ZERO user
  // feedback. The watchdog aborts after getProviderStallTimeoutMs of silence
  // and is re-armed by stall.pet() on every chunk. Cheap models (which run
  // mostly as sub-agents via SAMR) hit this most.
  // Second timer (progressTimeoutMs) is the no-forward-progress guard: the
  // stall timer re-arms on EVERY chunk — including a reasoning model's
  // `reasoning-delta` chunks — so a sub-agent stuck in an endless
  // chain-of-thought keeps petting it and it never fires (observed live
  // 2026-07-10: a deepseek-v4-flash sprint sub-agent churned reasoning for
  // 30+ min, 1.4M input tokens, ZERO text/tool output; the 2-min stall
  // watchdog never tripped). The progress timer is reset ONLY by
  // stall.petProgress() on real output (text-delta / tool-call), so a runaway
  // reasoning loop is aborted while a legitimately long reasoning burst that
  // DOES eventually emit output survives. Both timers abort the same signal
  // and set stallTriggered, so the existing surface-and-return path handles it.
  const stall = createStallWatchdog(
    getProviderStallTimeoutMs(),
    () => {
      st.stallTriggered = true;
    },
    {
      progressTimeoutMs: getProviderProgressTimeoutMs(),
      onProgressFire: () => {
        st.stallTriggered = true;
        console.error(
          `[stream-runner] sub-agent aborted: no text/tool output for ${getProviderProgressTimeoutMs()}ms ` +
            `(runaway reasoning / no forward progress) model=${childRuntime.modelId}`,
        );
      },
    },
    // Hold open while an interactive card blocks, or while one of THIS worker's
    // tools is still running inside its own declared deadline (same rule as the
    // top-level loop in tool-engine.ts). A tool past its deadline + grace no
    // longer suppresses, so a wedged tool is still caught.
    () => isInteractivePaused() || isToolActivityLive(Date.now(), ownedToolActivities),
  );
  // Round 6 (G8 HIGH B): the top-level turn watchdog cannot see ANY of this
  // sub-agent's own chunks — its whole run happens inside ONE `task` tool
  // call from the parent turn's perspective (turn-watchdog.ts's own header
  // comment names exactly this class of gap: "WEDGES inside a tool call...
  // a `task` sub-agent"). Unlike the main model call (tool-engine.ts),
  // where the parent's watchdog resumes seeing real progress the instant
  // streaming starts (each chunk is yielded up), a sub-agent's chunks are
  // never yielded to the parent's generator at all — so liveness must be
  // pinged on the parent's behalf for the sub-agent's WHOLE run, not just
  // its first-byte wait. `stall.pet()` (below, called on every chunk in the
  // `for await` drain loop) is wrapped to ping unconditionally on EVERY
  // call, not just the first — that is the difference from tool-engine.ts's
  // wrapper. The bounded pre-first-byte pinger still applies its own
  // ceiling (`getFirstTokenTimeoutMs()`) for the wait before that first
  // chunk arrives.
  const stopFirstTokenPing = startPeriodicTurnProgressPing({
    maxMs: getFirstTokenTimeoutMs(),
    onCeiling: () => {
      breadcrumb("pre-stream.subAgentStream.firstTokenCeiling", {
        sessionId: deps.getSessionId(),
        model: childRuntime.modelId,
        maxMs: getFirstTokenTimeoutMs(),
      });
    },
  });
  const _origStallPet = stall.pet.bind(stall);
  const _origStallDispose = stall.dispose.bind(stall);
  (stall as { pet: () => void }).pet = () => {
    stopFirstTokenPing(); // no-op after the first call — see doc comment above
    pingTurnProgress(); // keep pinging on EVERY chunk for the sub-agent's whole run
    _origStallPet();
  };
  (stall as { dispose: () => void }).dispose = () => {
    stopFirstTokenPing();
    _origStallDispose();
  };
  // N3 — usefulness guard. Both timers above are re-armed by EMISSION: `pet()`
  // by any chunk, `petProgress()` by a text-delta or a tool-call. A sub-agent
  // that emits a failing tool call every few seconds therefore keeps both
  // alive indefinitely (measured: 176 steps / 1116s / ~7.45M input tokens,
  // max inter-step gap 30.5s — no time threshold could separate it from a
  // healthy run whose max gap is 30.2s). The discriminator is the RESULT:
  // N consecutive same-class tool failures with no successful tool result in
  // between means the turn is producing nothing. Aborts the same stream via
  // its own controller so the in-flight provider request is actually
  // cancelled, not merely un-awaited.
  const failureLoopDetector = createToolFailureLoopDetector();
  const failureLoopController = new AbortController();
  return { stall, failureLoopDetector, failureLoopController };
}
