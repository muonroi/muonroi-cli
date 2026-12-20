// Drain the main-turn fullStream of one stream attempt (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md): pet the stall watchdog on
// provider bytes, count chunks per attempt and per step (`chunksThisStep` is reset at every
// `finish-step` here AND in prepareStep), stop on cancel or the terminal `finish`, and hand
// every other part to handleStreamPart. `restart` / `end` return from inside the for-await
// (closing the provider iterator); a normal drain disposes the stall watchdog and returns
// `next`. Moved verbatim from runStreamAttempt. Must not import tool-engine.ts or message-processor.ts.
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { wireDebug } from "../providers/wire-debug.js";
import type { StreamChunk } from "../types/index";
import { setLoopBreadcrumb } from "../utils/event-loop-monitor.js";
import { abortableStream } from "../utils/llm-deadline.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { DrainOutcome } from "./tool-engine-finalize.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { handleStreamPart, type StreamPartContext } from "./tool-engine-stream-parts.js";
import type { armProviderWatchdog } from "./tool-engine-watchdog.js";

/** Consumes the attempt's fullStream; `next` once it drained normally. */
export async function* drainMainStream(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: {
    deps: MessageProcessorDeps;
    signal: ToolEngineArgs["signal"];
    stall: ReturnType<typeof armProviderWatchdog>["stall"];
    providerSignal: AbortSignal;
    result: StreamPartContext["result"];
    _topCallId: string;
    partCx: StreamPartContext;
  },
): AsyncGenerator<StreamChunk, DrainOutcome, unknown> {
  const { deps, signal, stall, providerSignal, result, _topCallId, partCx } = cx;
  const _wireProviderIdTop = turn.runtime.modelInfo?.provider ?? "unknown";
  for await (const part of abortableStream(result.fullStream, providerSignal, `provider stream ${_topCallId}`, {
    type: "abort",
  })) {
    // AI SDK emits start before doStream resolves; this is not a provider byte.
    const providerPart = part.type !== "start" && part.type !== "start-step" && part.type !== "abort";
    if (providerPart) {
      if (attempt.chunksThisAttempt === 0)
        breadcrumb("mainStream.firstProviderPart", {
          sessionId: deps.session?.id,
          callId: _topCallId,
          partType: part.type,
        });
      stall.pet();
    }
    // Breadcrumb the chunk type: if the loop blocks while draining the
    // stream, this says which part kind we were handling when it froze.
    setLoopBreadcrumb(`stream:${String(part.type ?? "unknown")}`);
    // Count only real content parts. The watchdog abort itself surfaces
    // as an "abort" part — counting it would defeat the TTFB-stall gate
    // (a frozen-before-first-byte stall yields ONLY the abort part).
    if (providerPart) {
      attempt.chunksThisAttempt++;
      attempt.chunksThisStep++;
    }
    // SDK can prepare the next request before its previous step tail is drained.
    if (part.type === "finish-step") attempt.chunksThisStep = 0;
    if (signal.aborted) {
      yield { type: "content", content: "\n\n[Cancelled]" };
      break;
    }

    if (wireDebug.enabled) {
      wireDebug.logChunk(_wireProviderIdTop, String(part.type ?? "unknown"), {
        hasText:
          typeof (part as { text?: string }).text === "string" ? (part as { text: string }).text.length : undefined,
        hasReasoning:
          typeof (part as unknown as { reasoning?: string }).reasoning === "string"
            ? (part as unknown as { reasoning: string }).reasoning.length
            : undefined,
      });
      if (part.type === "error") {
        wireDebug.logError(_wireProviderIdTop, (part as { error?: unknown }).error);
      }
    }

    // Terminal part of the ENTIRE multi-step turn (AI SDK v6 emits exactly
    // one `finish` after every step's `finish-step`; it carries the final
    // finishReason/totalUsage). onFinish has already run by now (usage
    // recorded + llm-done emitted, and result.response is resolved), so
    // there is nothing left to drain. Some providers — observed live:
    // xai/grok-composer-2.5-fast — emit `finish` but then never CLOSE the
    // fullStream async iterator, so `for await` would block on the next
    // `.next()` until the turn watchdog fires (up to MUONROI_TURN_IDLE_MS).
    // Breaking on `finish` finalizes the turn immediately instead. Safe:
    // `finish` is strictly last, so this can never truncate a multi-step
    // turn (per-step boundaries are `finish-step`, handled by fall-through).
    if (part.type === "finish") {
      break;
    }

    const outcome = yield* handleStreamPart(part, turn, attempt, stream, partCx);
    if (outcome.kind === "restart") return { kind: "restart" };
    if (outcome.kind === "end") return { kind: "end" };
  }
  stall.dispose(); // stream drained normally — stop the stall watchdog
  return { kind: "next" };
}
