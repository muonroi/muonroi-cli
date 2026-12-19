// worker-stream-drain.ts — one job: consume a worker stream call's parts (text, tool calls, tool
// outcomes, errors) into WorkerCallState and say how the drain ended (DrainEnd).

import type { streamText, TextStreamPart, ToolSet } from "ai";
import { wireDebug } from "../providers/wire-debug.js";
import { logger } from "../utils/logger.js";
import { buildToolFailureLoopMessage, TOOL_FAILURE_LOOP_ABORT_REASON } from "./stall-watchdog.js";
import { noteToolActivityProgress } from "./tool-activity.js";
import { formatSubagentActivity } from "./tool-utils";
import type { WorkerCallEnv, WorkerCallState, WorkerRunResult } from "./worker-call-state.js";
import type { WorkerWatchdog } from "./worker-watchdog.js";

/** How a drain ended: an early runStream result, or a fully drained stream (go on to the exits). */
export type DrainEnd = { kind: "returned"; result: WorkerRunResult } | { kind: "drained" };

/** What the part handlers tell the for-await that owns the iterator to do. */
type PartStep = "continue" | "break";

type WorkerPart = TextStreamPart<ToolSet>;

interface DrainCx {
  env: WorkerCallEnv;
  st: WorkerCallState;
  guards: WorkerWatchdog;
  /** Drain-local counters (were runStream locals). */
  counts: { subTokenIndex: number; textDeltaCount: number };
}

function handleTextDelta(cx: DrainCx, part: Extract<WorkerPart, { type: "text-delta" }>): PartStep {
  const { st, counts } = cx;
  const { stall } = cx.guards;
  const { progress, subCallId } = cx.env;
  stall.petProgress(); // real forward progress — reset the no-progress guard
  if (part.text.length > 0) noteToolActivityProgress();
  counts.textDeltaCount++;
  st.assistantText += part.text;
  st.terminalStepText += part.text;
  if (progress) progress.text += part.text;
  // Task 2.6b — emit llm-token (agent-mode only; high-volume, default-off per Phase 4).
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "llm-token",
      correlationId: subCallId,
      delta: part.text,
      tokenIndex: counts.subTokenIndex++,
    });
  } catch (err) {
    // Best-effort, per token — debug only so a broken runtime cannot flood the log.
    logger.debug("orchestrator", "agent-runtime llm-token emit failed", {
      correlationId: subCallId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return "continue";
}

function handleToolCall(cx: DrainCx, part: Extract<WorkerPart, { type: "tool-call" }>): PartStep {
  const { st } = cx;
  const { stall } = cx.guards;
  const { progress, onActivity } = cx.env;
  stall.petProgress(); // real forward progress — reset the no-progress guard
  noteToolActivityProgress();
  st.toolCallCount++;
  st.terminalStepHadTools = true;
  if (progress) progress.toolCalls++;
  st.lastActivity = formatSubagentActivity(part.toolName, part.input);
  onActivity?.(st.lastActivity);
  return "continue";
}

// N3 — feed the usefulness guard. NOTE: deliberately NOT petProgress().
// A tool RESULT is only forward progress when it is not a repeat of the
// same failure; the detector decides, and the timers stay driven by
// emission (unchanged behaviour for every non-looping turn).
function handleToolOutcome(cx: DrainCx, part: Extract<WorkerPart, { type: "tool-result" | "tool-error" }>): PartStep {
  const { st } = cx;
  const { failureLoopDetector, failureLoopController } = cx.guards;
  const { prepared, childRuntime, onActivity } = cx.env;
  const isErrorPart = part.type === "tool-error";
  const payload = isErrorPart
    ? (part as unknown as { error?: unknown }).error
    : (part as unknown as { output?: unknown }).output;
  const toolName = (part as unknown as { toolName?: string }).toolName ?? "unknown";
  const errorText =
    payload instanceof Error ? payload.message : typeof payload === "string" ? payload : JSON.stringify(payload);
  if (isErrorPart && errorText?.includes("permission_required:")) {
    st.failureLoopMessage = `Worker stopped after permission refusal: ${errorText}. No automatic tool retry. The user can select /permissions auto|yolo or relaunch after repairing the approval channel; expired/denied requests are not renewed.`;
    logger.file("warn", "orchestrator", "Worker permission failure is terminal for this attempt", {
      tool: toolName,
      error: errorText,
    });
    failureLoopController.abort(new DOMException(TOOL_FAILURE_LOOP_ABORT_REASON, "AbortError"));
    return "break";
  }
  if (prepared.subAgentCapState?.hardRefusals && errorText?.startsWith("[sub-agent tool budget exhausted"))
    return "continue";
  const outcome = failureLoopDetector.record(toolName, payload, isErrorPart);
  if (outcome.tripped) {
    st.failureLoopMessage = buildToolFailureLoopMessage(
      toolName,
      outcome.runLength,
      failureLoopDetector.lastFailureText(),
    );
    logger.error("orchestrator", "[stream-runner] sub-agent terminated: failing-tool-loop guard fired", {
      tool: toolName,
      runLength: outcome.runLength,
      failureClass: outcome.failureClass ?? undefined,
      model: childRuntime.modelId,
    });
    onActivity?.(`tool-failure-loop: ${toolName} failed ${outcome.runLength}x identically`);
    // Cancel the in-flight provider request instead of abandoning it.
    failureLoopController.abort(new DOMException(TOOL_FAILURE_LOOP_ABORT_REASON, "AbortError"));
    return "break";
  }
  // A parent FLOW/council tool owns this nested worker's idle lease.
  // Successful reads/results are progress even before any council text
  // streams. The scoped registry never extends an explicit deadline,
  // renews another request or revives an already expired lease.
  if (!isErrorPart && !outcome.failureClass) noteToolActivityProgress();
  return "continue";
}

/**
 * Drains `result.fullStream`. The for-await here owns the iterator, so every `break` stays in it;
 * permission refusal is checked first in the tool-result branch, then the budget skip, then the
 * failing-tool-loop detector. `result.response` is awaited (unless stalled) inside the try.
 */
export async function drainWorkerStream(
  env: WorkerCallEnv,
  st: WorkerCallState,
  result: Pick<ReturnType<typeof streamText<ToolSet>>, "fullStream" | "response">,
  guards: WorkerWatchdog,
): Promise<DrainEnd> {
  const { prepared, childRuntime, signal, debugSubagent, debugLog } = env;
  const { stall } = guards;
  const counts = { subTokenIndex: 0, textDeltaCount: 0 };
  const cx: DrainCx = { env, st, guards, counts };
  const partCounts: Record<string, number> = {};
  const wireProviderIdSub = childRuntime.modelInfo?.provider ?? "unknown";
  try {
    for await (const part of result.fullStream) {
      stall.pet(); // chunk arrived — reset the stall watchdog
      if (signal?.aborted) {
        break;
      }

      if (part.type === "start-step") {
        st.terminalStepText = "";
        st.terminalStepHadTools = false;
      }
      if (part.type === "finish") st.finalFinishReason = part.finishReason;
      if (debugSubagent) {
        partCounts[part.type] = (partCounts[part.type] ?? 0) + 1;
      }

      if (wireDebug.enabled) {
        wireDebug.logChunk(wireProviderIdSub, String(part.type ?? "unknown"), {
          hasText:
            typeof (part as { text?: string }).text === "string" ? (part as { text: string }).text.length : undefined,
          hasReasoning:
            typeof (part as unknown as { reasoning?: string }).reasoning === "string"
              ? (part as unknown as { reasoning: string }).reasoning.length
              : undefined,
          errorMsg:
            part.type === "error"
              ? (() => {
                  const e = (part as { error?: unknown }).error;
                  wireDebug.logError(wireProviderIdSub, e);
                  return typeof (e as Error)?.message === "string" ? (e as Error).message : String(e);
                })()
              : undefined,
        });
      }

      // Preserve the provider error before response rejects with the SDK's
      // generic NoOutputGeneratedError (or an empty response looks successful).
      if (part.type === "error") throw part.error;

      const step =
        part.type === "text-delta"
          ? handleTextDelta(cx, part)
          : part.type === "tool-call"
            ? handleToolCall(cx, part)
            : part.type === "tool-result" || part.type === "tool-error"
              ? handleToolOutcome(cx, part)
              : undefined;
      if (step === "break") break;
      if (step === "continue") continue;

      if (debugSubagent) {
        // Capture finish reasons + error parts that we'd otherwise swallow.
        if ((part as { type: string }).type === "error") {
          const errPart = (part as { error?: unknown }).error;
          debugLog("Sub-agent stream error", { errorName: errPart instanceof Error ? errPart.name : typeof errPart });
        }
        if ((part as { type: string }).type === "finish") {
          const reason = (part as { finishReason?: string }).finishReason ?? null;
          debugLog("Sub-agent stream finished", { reason });
        }
      }
    }

    // N3 — the guard broke out of the drain loop; return BEFORE awaiting
    // `result.response`, which would reject on the abort we just issued.
    if (st.failureLoopMessage) {
      return {
        kind: "returned",
        result: {
          output: st.failureLoopMessage,
          lastActivity: st.lastActivity,
          cancelled: false,
          assistantText: st.assistantText,
          failureLoop: st.failureLoopMessage,
        },
      };
    }

    if (signal?.aborted) {
      return {
        kind: "returned",
        result: {
          output: "[Cancelled]",
          lastActivity: st.lastActivity,
          cancelled: true,
          assistantText: st.assistantText,
        },
      };
    }

    if (debugSubagent) {
      debugLog("Sub-agent stream ended", {
        textDeltaCount: counts.textDeltaCount,
        toolCallCount: st.toolCallCount,
        assistantTextLen: st.assistantText.length,
        partCounts,
      });
    }

    // A stall abort normally ENDS the stream (an `abort` part) instead of
    // throwing, so it used to fall through to "worker_incomplete: no final
    // answer was produced" with synthesis skipped — the stall was never named
    // (5 of 6 such TCIS jobs). Handle it explicitly below.
    if (!st.stallTriggered) await result.response;
  } catch (err) {
    // Provider stalled (no chunk within the stall timeout): surface a clear
    // error toast + a failed ToolResult instead of an opaque hang/throw.
    // Returning (not throwing) means run()'s transient-retry path is skipped
    // — a stalled provider would just stall again for another full timeout.
    // (retry-classifier also marks provider-stall non-transient as defence.)
    // N3 — our own cancellation surfaced as a throw (the SDK rejected the
    // stream on the abort). Report the guard's reason, not the abort error.
    if (st.failureLoopMessage) {
      logger.error("orchestrator", "[stream-runner] failing-tool-loop abort surfaced as a stream rejection", {
        error: err instanceof Error ? err.message : String(err),
        model: childRuntime.modelId,
      });
      return {
        kind: "returned",
        result: {
          output: st.failureLoopMessage,
          lastActivity: st.lastActivity,
          cancelled: false,
          assistantText: st.assistantText,
          failureLoop: st.failureLoopMessage,
        },
      };
    }
    if (!st.stallTriggered) throw err;
    logger.file("warn", "orchestrator", "Worker stream rejected after a provider-stall abort", {
      model: childRuntime.modelId,
      artifactJobPath: prepared.request.artifactJobPath,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    stall.dispose();
  }
  return { kind: "drained" };
}
