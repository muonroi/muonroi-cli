import type { ToolSet } from "ai";
import type { ProviderId } from "../providers/types.js";
import type { BashTool } from "../tools/bash";
import { createBuiltinTools } from "../tools/registry.js";
import type { AgentMode, TaskRequest, ToolResult } from "../types/index";
import type { PlanReviewBudget } from "../workflow/review-budget.js";
import type {
  BatchChatCompletionResponse,
  BatchClientOptions,
  BatchFunctionTool,
  LegacyProvider,
} from "./agent-options";
import type { DeliverableReport } from "./deliverable-gate.js";
import type { ExecutionRole } from "./orchestration-policy.js";

export async function toolSetToBatchTools(_tools: ToolSet): Promise<BatchFunctionTool[]> {
  // Batch API not supported with Anthropic in Phase 0. Phase 1 may add this.
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

export async function createBatch(_opts: BatchClientOptions & { name?: string }): Promise<{ batch_id: string }> {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

export async function addBatchRequests(
  _opts: BatchClientOptions & { batchId: string; batchRequests: unknown[] },
): Promise<void> {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

export async function pollBatchRequestResult(
  _opts: BatchClientOptions & { batchId: string; batchRequestId: string },
): Promise<unknown> {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

export function getBatchChatCompletion(_result: unknown): BatchChatCompletionResponse {
  throw new Error("Batch API not available in Phase 0. Use standard streaming mode.");
}

export function createTools(
  _bash: unknown,
  _provider: LegacyProvider,
  _mode: unknown,
  _opts?: {
    executionRole?: ExecutionRole;
    hasWakePoll?: boolean;
    credentialedProvider?: ProviderId;
    runTask?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
    runDelegation?: (request: TaskRequest, abortSignal?: AbortSignal) => Promise<ToolResult>;
    readDelegation?: (
      id: string,
      artifact?: import("../types/index.js").DelegationArtifactReadInput,
    ) => Promise<ToolResult>;
    sendDelegation?: (
      id: string,
      message: string,
      replyTo: string | undefined,
      toolCallId: string,
      signal?: AbortSignal,
      writeScope?: string[],
    ) => Promise<ToolResult>;
    acceptDelegation?: (input: import("../types/index.js").DelegationAcceptanceInput) => Promise<ToolResult>;
    startCouncil?: (input: {
      topic: string;
      reason: string;
      context: string;
      outputContract: string;
    }) => Promise<ToolResult>;
    startPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["startPlanReview"];
    readPlanReview?: import("../workflow/async-plan-review.js").AsyncPlanReviewHost["readPlanReview"];
    /** Host-recorded evidence of the session's finished workers, for the FLOW verify council. */
    verifyWorkerEvidence?: () => Promise<string>;
    deliverableReport?: () => Promise<DeliverableReport | null>;
    planReviewBudget?: PlanReviewBudget;
    listDelegations?: () => Promise<ToolResult>;
    killDelegation?: (id: string) => Promise<ToolResult>;
    scheduleManager?: unknown;
    subagents?: unknown[];
    sendTelegramFile?: (filePath: string) => Promise<ToolResult>;
    sessionId?: string;
    modelId?: string;
  },
): ToolSet {
  return createBuiltinTools(_bash as BashTool, (_mode ?? "agent") as AgentMode, {
    executionRole: _opts?.executionRole,
    hasWakePoll: _opts?.hasWakePoll,
    credentialedProvider: _opts?.credentialedProvider,
    runTask: _opts?.runTask,
    runDelegation: _opts?.runDelegation,
    readDelegation: _opts?.readDelegation,
    sendDelegation: _opts?.sendDelegation,
    acceptDelegation: _opts?.acceptDelegation,
    startCouncil: _opts?.startCouncil,
    startPlanReview: _opts?.startPlanReview,
    readPlanReview: _opts?.readPlanReview,
    verifyWorkerEvidence: _opts?.verifyWorkerEvidence,
    deliverableReport: _opts?.deliverableReport,
    planReviewBudget: _opts?.planReviewBudget,
    listDelegations: _opts?.listDelegations,
    killDelegation: _opts?.killDelegation,
    modelId: _opts?.modelId,
    sessionId: _opts?.sessionId,
  });
}
