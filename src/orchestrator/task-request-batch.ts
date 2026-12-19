/**
 * Batch-API sub-agent task loop (moved from orchestrator.ts, Agent split phase 2).
 *
 * `Agent.runTaskRequestBatch` stays as a delegator (StreamRunner and tests call it)
 * and builds the host from late-bound closures; the "task" usage source stays in
 * orchestrator.ts inside `recordTaskUsage`.
 */

import type { ModelMessage, ToolSet } from "ai";
import { getProviderCapabilities } from "../providers/capabilities.js";
import { apiBaseFor } from "../providers/endpoints.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import { requireRuntimeProvider, type resolveModelRuntime, shouldDropParam } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import type { TaskRequest, ToolCall, ToolResult } from "../types/index";
import { getSubAgentCompactKeepLast, getSubAgentCompactThresholdChars, loadUserSettings } from "../utils/settings";
import type { BatchClientOptions, ProcessMessageUsage } from "./agent-options";
import {
  addBatchRequests,
  createBatch,
  getBatchChatCompletion,
  pollBatchRequestResult,
  toolSetToBatchTools,
} from "./batch-api-stubs.js";
import {
  accumulateUsage,
  buildAssistantBatchMessage,
  buildBatchChatCompletionRequest,
  buildBatchName,
  buildToolBatchMessage,
  type ExecutedBatchTool,
  getBatchUsage,
  hasUsage,
  parseToolArgumentsOrRaw,
  toLocalToolCall,
} from "./batch-utils";
import type { CrossTurnDedup } from "./cross-turn-dedup.js";
import { createNoProgressGuard } from "./no-progress-guard.js";
import { noteElidedForCap, type SubAgentCapState } from "./sub-agent-cap.js";
import { compactSubAgentMessages } from "./subagent-compactor.js";
import { firstLine, formatSubagentActivity, toToolResult } from "./tool-utils";

export interface TaskRequestBatchHost {
  getClientOptions(signal?: AbortSignal): BatchClientOptions;
  recordTaskUsage(usage: ProcessMessageUsage, model: string): void;
  getCrossTurnDedup(): CrossTurnDedup | null;
  getMaxTokens(): number;
  getProviderId(): ProviderId;
}

export async function executeBatchToolCall(
  tools: ToolSet,
  toolCall: ToolCall,
  messages: ModelMessage[],
  signal?: AbortSignal,
): Promise<{ input: unknown; result: ToolResult }> {
  const tool = tools[toolCall.function.name];
  if (!tool || tool.type === "provider" || typeof tool.execute !== "function") {
    return {
      input: parseToolArgumentsOrRaw(toolCall.function.arguments),
      result: {
        success: false,
        output: `Tool "${toolCall.function.name}" is unavailable in batch mode.`,
      },
    };
  }

  let parsedInput: unknown;
  try {
    parsedInput = toolCall.function.arguments.trim() ? JSON.parse(toolCall.function.arguments) : {};
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      input: toolCall.function.arguments,
      result: {
        success: false,
        output: `Tool "${toolCall.function.name}" received invalid JSON arguments: ${message}`,
      },
    };
  }

  try {
    const output = await tool.execute(parsedInput as never, {
      toolCallId: toolCall.id,
      messages,
      abortSignal: signal,
    });
    return {
      input: parsedInput,
      result: toToolResult(output, toolCall.function.name),
    };
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      input: parsedInput,
      result: {
        success: false,
        output: `Tool "${toolCall.function.name}" failed: ${message}`,
      },
    };
  }
}

export async function runTaskRequestBatchWith(
  host: TaskRequestBatchHost,
  args: {
    request: TaskRequest;
    childMessages: ModelMessage[];
    childSystem: string;
    childRuntime: ReturnType<typeof resolveModelRuntime>;
    childTools: ToolSet;
    maxSteps: number;
    initialDetail: string;
    subAgentCapState: SubAgentCapState;
    onActivity?: (detail: string) => void;
    signal?: AbortSignal;
  },
): Promise<ToolResult> {
  const {
    request,
    childMessages,
    childSystem,
    childRuntime,
    childTools,
    maxSteps,
    initialDetail,
    subAgentCapState,
    onActivity,
    signal,
  } = args;

  const childCaps = getProviderCapabilities(requireRuntimeProvider(childRuntime));
  if (childCaps.usesResponsesAPI(childRuntime.modelInfo)) {
    throw new Error("Batch mode currently supports chat-completions models only.");
  }

  const batchTools = !childCaps.supportsClientTools(childRuntime.modelInfo)
    ? []
    : await toolSetToBatchTools(childTools);
  const workerProvider = requireRuntimeProvider(childRuntime);
  const workerClientOptions =
    workerProvider === host.getProviderId()
      ? host.getClientOptions(signal)
      : {
          apiKey: await loadKeyForProvider(workerProvider),
          baseURL: loadUserSettings().providers?.[workerProvider]?.baseURL ?? apiBaseFor(workerProvider),
          signal,
        };
  const batch = await createBatch({
    ...workerClientOptions,
    name: buildBatchName(`task-${request.agent}`, request.description),
  });

  const turnMessages: ModelMessage[] = [];
  const totalUsage: ProcessMessageUsage = {};
  let assistantText = "";
  let lastActivity = initialDetail;

  // Phase B3 parity: the streamText sub-agent path compacts older tool
  // results in prepareStep, but this batch path historically concatenated
  // `[...childMessages, ...turnMessages]` unbounded every round — on a long
  // batch loop the re-sent history balloons exactly like the stream path did
  // before B3. Apply the same compactor here (round >= 1, mirroring the
  // stream path's `stepNumber >= 1` gate). High-value results stay verbatim.
  const batchChildCtxWindow = childRuntime.modelInfo?.contextWindow ?? 0;
  const batchCompactThreshold = getSubAgentCompactThresholdChars(batchChildCtxWindow);
  const batchCompactKeepLast = getSubAgentCompactKeepLast();
  const batchIsReasoningModel = childRuntime.modelInfo?.reasoning === true;
  // `maxSteps` is Infinity only inside an `/ideal` run (no limits, user decision;
  // see StreamRunner.setup). Such a loop ends when the model stops calling tools,
  // or when consecutive rounds only repeat calls it already made with the same
  // results (no-progress-guard.ts).
  const batchNoProgress = Number.isFinite(maxSteps) ? null : createNoProgressGuard();
  const batchRounds: unknown[] = [];
  for (let round = 0; round < maxSteps; round++) {
    const batchRequestId = `task-${Date.now()}-${round + 1}`;
    const roundMessages =
      round < 1
        ? [...childMessages, ...turnMessages]
        : compactSubAgentMessages([...childMessages, ...turnMessages], {
            thresholdChars: batchCompactThreshold,
            keepLastTurns: batchCompactKeepLast,
            contextWindowTokens: batchChildCtxWindow,
            contextFillRatio: batchIsReasoningModel ? 0.3 : undefined,
            stripOldReasoning: batchIsReasoningModel,
            // Keep both dedup ledgers honest: anything elided here left the
            // model's view, so no pointer from either layer may name it any more.
            onElide: (ids) => {
              noteElidedForCap(subAgentCapState, ids);
              host.getCrossTurnDedup()?.noteElided(ids);
            },
          });
    await addBatchRequests({
      ...workerClientOptions,
      batchId: batch.batch_id,
      batchRequests: [
        {
          batch_request_id: batchRequestId,
          batch_request: {
            chat_get_completion: buildBatchChatCompletionRequest({
              modelId: childRuntime.modelId,
              system: childSystem,
              messages: roundMessages,
              temperature: childRuntime.modelInfo?.fixedTemperature ?? (request.agent === "explore" ? 0.2 : 0.5),
              // shouldDropParam, not acceptsParam alone — the OAuth registry
              // veto (`unsupportedParams`) is invisible to the catalog check
              // and 400s on ChatGPT Codex. See compaction.ts.
              maxOutputTokens: shouldDropParam(childRuntime, "maxOutputTokens")
                ? undefined
                : Math.min(host.getMaxTokens(), 8_192),
              reasoningEffort: childRuntime.reasoningEffort,
              tools: batchTools,
            }),
          },
        },
      ],
    });

    const result = await pollBatchRequestResult({
      ...workerClientOptions,
      batchId: batch.batch_id,
      batchRequestId,
    });
    const response = getBatchChatCompletion(result);
    accumulateUsage(totalUsage, getBatchUsage(response));

    const choice = response.choices[0];
    if (!choice) {
      throw new Error("Batch response did not contain any choices.");
    }
    const content = choice?.message.content ?? "";
    if (content) {
      assistantText += content;
    }

    const requestMessages = [...childMessages, ...turnMessages];
    const toolCalls = (choice?.message.tool_calls ?? []).map(toLocalToolCall);
    const assistantMessage = buildAssistantBatchMessage(content, toolCalls);
    if (assistantMessage) {
      turnMessages.push(assistantMessage);
    }

    if (toolCalls.length === 0) {
      if (hasUsage(totalUsage)) {
        host.recordTaskUsage(totalUsage, childRuntime.modelId);
      }
      const output = assistantText.trim() || `Task completed. Last action: ${lastActivity}`;
      return {
        success: true,
        output,
        task: {
          agent: request.agent,
          description: request.description,
          summary: firstLine(output),
          activity: lastActivity,
        },
      };
    }

    const toolParts: ExecutedBatchTool[] = [];
    for (const toolCall of toolCalls) {
      const nextActivity = formatSubagentActivity(
        toolCall.function.name,
        parseToolArgumentsOrRaw(toolCall.function.arguments),
      );
      lastActivity = nextActivity;
      onActivity?.(nextActivity);

      const executed = await executeBatchToolCall(childTools, toolCall, requestMessages, signal);
      toolParts.push({
        toolCall,
        input: executed.input,
        toolResult: executed.result,
      });
    }

    const toolMessage = buildToolBatchMessage(toolParts);
    if (toolMessage) {
      turnMessages.push(toolMessage);
    }

    if (batchNoProgress) {
      batchRounds.push({
        toolCalls: toolParts.map((p) => ({
          toolCallId: p.toolCall.id,
          toolName: p.toolCall.function.name,
          input: p.input,
        })),
        toolResults: toolParts.map((p) => ({ toolCallId: p.toolCall.id, output: p.toolResult })),
      });
      if (batchNoProgress(batchRounds)) {
        console.error(
          `[orchestrator] batch sub-agent stopped after ${round + 1} rounds: rounds only repeated earlier calls with identical results (no progress)`,
          { agent: request.agent, model: childRuntime.modelId },
        );
        if (hasUsage(totalUsage)) {
          host.recordTaskUsage(totalUsage, childRuntime.modelId);
        }
        const output =
          assistantText.trim() ||
          `Task stopped: no progress after ${round + 1} batch rounds. Last action: ${lastActivity}`;
        return {
          success: false,
          output,
          task: { agent: request.agent, description: request.description, summary: output, activity: lastActivity },
        };
      }
    }
  }

  if (hasUsage(totalUsage)) {
    host.recordTaskUsage(totalUsage, childRuntime.modelId);
  }
  const output = assistantText.trim() || `Task stopped after ${maxSteps} batch rounds. Last action: ${lastActivity}`;
  return {
    success: false,
    output,
    task: {
      agent: request.agent,
      description: request.description,
      summary: output,
      activity: lastActivity,
    },
  };
}
