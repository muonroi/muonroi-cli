// worker-step-telemetry.ts — one job: record what each worker step and the whole stream call
// did and cost (subagent_step meter, tool_call/tool_result forensic rows, billed usage, llm-done).

import type { StreamTextOnFinishCallback, StreamTextOnStepFinishCallback, ToolSet } from "ai";
import { logInteraction } from "../storage/interaction-log.js";
import { logger } from "../utils/logger.js";
import { asNumber } from "./batch-utils";
import { extractProviderOptionsShape } from "./provider-options-shape.js";
import { buildSubAgentStepData, isSubAgentStepMeterEnabled } from "./subagent-step-meter.js";
import type { WorkerBilling, WorkerCallEnv, WorkerCallState } from "./worker-call-state.js";

export interface WorkerStepTelemetry {
  onStepFinish: StreamTextOnStepFinishCallback<ToolSet>;
  onFinish: StreamTextOnFinishCallback<ToolSet>;
}

export function createWorkerStepTelemetry(
  env: WorkerCallEnv,
  st: WorkerCallState,
  billing: WorkerBilling,
): WorkerStepTelemetry {
  const { deps, prepared, childRuntime, subCallId, childProviderOptions } = env;
  // Per-step cache instrumentation: the aggregate `task` usage event only
  // reports one cache-hit % for the whole sub-agent run, so an 8% aggregate
  // can't be attributed to a step (is the growing prefix uncacheable, or does
  // one late step dominate?). Record each step's input vs cache_read so the
  // cache curve across the tool loop is falsifiable — the measure-first rule
  // before any mid-loop-compaction / cache-key change. Opt out with
  // MUONROI_SUBAGENT_STEP_METER=0 (default on, fail-open, one tiny row/step).
  const stepMeterEnabled = isSubAgentStepMeterEnabled();
  return {
    onStepFinish: ({ usage, toolCalls, toolResults }) => {
      const idx = st.subStepIndex++;
      if (!stepMeterEnabled) return;
      const sid = deps.getSessionId();
      if (!sid) return; // nowhere to attribute
      try {
        const data = buildSubAgentStepData(usage, { stepIndex: idx, callId: subCallId });
        logInteraction(sid, "subagent_step", {
          eventSubtype: prepared.agentKey,
          model: childRuntime.modelId,
          inputTokens: data.inputTokens,
          outputTokens: data.outputTokens,
          data: { ...data },
        });
        // WHAT the sub-agent actually did — previously invisible. Sub-agent
        // steps wrote a token meter and nothing else, so the delegation that
        // dominates a session's cost (72% of input tokens in session
        // 811336618ee0) left no record of which files it read or which
        // searches it ran. Same event types as the top-level tool loop, so
        // existing forensics queries pick these up unchanged; `subAgent` +
        // `callId` distinguish them from parent-turn rows.
        for (const tc of toolCalls ?? []) {
          const call = tc as { toolCallId?: string; toolName?: string; input?: unknown };
          logInteraction(sid, "tool_call", {
            eventSubtype: call.toolName ?? "unknown",
            data: {
              toolCallId: call.toolCallId,
              argsPreview: JSON.stringify(call.input ?? {}).slice(0, 200),
              subAgent: prepared.agentKey,
              callId: subCallId,
              stepIndex: idx,
            },
          });
        }
        for (const tr of toolResults ?? []) {
          const res = tr as { toolCallId?: string; toolName?: string; output?: unknown };
          const rendered = typeof res.output === "string" ? res.output : JSON.stringify(res.output ?? null);
          logInteraction(sid, "tool_result", {
            eventSubtype: res.toolName ?? "unknown",
            data: {
              toolCallId: res.toolCallId,
              outputChars: rendered.length,
              outputPreview: rendered.slice(0, 200),
              subAgent: prepared.agentKey,
              callId: subCallId,
              stepIndex: idx,
            },
          });
        }
      } catch (err) {
        // Fail-open — instrumentation must never break a sub-agent step — but
        // never silent: a logging path that dies quietly is how this blind spot
        // would come back after being fixed.
        logger.error("orchestrator", "[subagent-step] interaction logging failed", {
          agent: prepared.agentKey,
          stepIndex: idx,
          error: (err as Error)?.message,
        });
      }
    },
    onFinish: ({ totalUsage, finishReason }) => {
      const tu = totalUsage as Record<string, unknown>;
      const details = tu.inputTokenDetails as Record<string, unknown> | undefined;
      const raw = tu.raw as Record<string, unknown> | undefined;
      const cacheReadTokens =
        asNumber(tu.cachedInputTokens) ??
        asNumber(details?.cacheReadTokens) ??
        asNumber(raw?.prompt_cache_hit_tokens) ??
        0;
      const cacheCreationTokens =
        asNumber(details?.cacheWriteTokens) ?? asNumber(raw?.cache_creation_input_tokens) ?? 0;
      billing.set({
        modelId: childRuntime.modelId,
        inputTokens: (billing.get()?.inputTokens ?? 0) + (asNumber(tu.inputTokens) ?? 0),
        outputTokens: (billing.get()?.outputTokens ?? 0) + (asNumber(tu.outputTokens) ?? 0),
        cachedInputTokens: (billing.get()?.cachedInputTokens ?? 0) + cacheReadTokens,
      });
      deps.recordUsage(
        { ...totalUsage, cacheReadTokens, cacheCreationTokens },
        "task",
        childRuntime.modelId,
        // O1 — thread THIS sub-agent's providerOptions shape so the task event
        // records its own shape, not whatever the mutable field last held.
        extractProviderOptionsShape(childProviderOptions),
      );
      // Task 2.6b — emit llm-done (agent-mode only).
      try {
        const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
          | { emitEvent: (e: unknown) => void }
          | undefined;
        _ar?.emitEvent({
          t: "event",
          kind: "llm-done",
          correlationId: subCallId,
          totalChars: st.assistantText.length,
          finishReason: finishReason ?? "stop",
        });
      } catch (err) {
        // Best-effort agent-runtime event; never break the stream.
        logger.debug("orchestrator", "agent-runtime llm-done emit failed", {
          correlationId: subCallId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      deps.setCurrentCallId("");
    },
  };
}
