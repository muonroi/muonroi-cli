// worker-call-state.ts — one job: hold the mutable state of ONE StreamRunner.runStream call.
//
// One object per call, created at the top of runStream. Field names are the call's former
// locals. The SDK callbacks (prepareStep, onStepFinish, onFinish, the stall watchdog) keep
// writing the object they closed over even when they fire late, so it is never reset in place.
// WorkerCallEnv is the call's read-only input, built once after the request wiring.

import type { ModelMessage, ToolSet } from "ai";
import type { getProviderCapabilities } from "../providers/capabilities.js";
import type { ResolvedModelRuntime, resolveMaxOutputTokensParam } from "../providers/runtime.js";
import type { PreparedSubAgentCall, StreamRunnerDeps } from "./stream-runner-types.js";
import type { TaskContext } from "./task-context.js";
import type { withTransientProviderRetry } from "./worker-stream-recovery.js";

export interface WorkerCallState {
  /** Every text delta of the call, in order (read late by onFinish for llm-done). */
  assistantText: string;
  /** Finish reason of the last stream or follow-up turn. */
  finalFinishReason: string | undefined;
  /** Text of the final SDK step only (reset on each start-step). */
  terminalStepText: string;
  /** Whether the final SDK step called a tool. */
  terminalStepHadTools: boolean;
  /** Last tool activity line shown to the parent. */
  lastActivity: string;
  // The last prompt the model actually saw (compacted/projected by prepareStep)
  // and how many SDK response messages it already covered. Follow-up turns
  // (forced synthesis, length continuation) build on THIS view rather than the
  // raw uncompacted transcript, which in steady-blue-sparrow/lively-amber-falcon
  // was 424-440k chars and tripped the 100k-token subagent input ceiling.
  lastStepView: { messages: ModelMessage[]; responseCount: number } | undefined;
  /** Set by the stall / progress watchdog when it aborts the call. */
  stallTriggered: boolean;
  /** Set when the failing-tool-loop guard or a permission refusal ends the call. */
  failureLoopMessage: string | null;
  /** Index of the next finished SDK step (onStepFinish). */
  subStepIndex: number;
  /** Tool calls seen in the drain. */
  toolCallCount: number;
  /** Text produced by the forced synthesis turn. */
  synthesizedText: string;
}

export function createWorkerCallState(lastActivity: string): WorkerCallState {
  return {
    assistantText: "",
    finalFinishReason: undefined,
    terminalStepText: "",
    terminalStepHadTools: false,
    lastActivity,
    lastStepView: undefined,
    stallTriggered: false,
    failureLoopMessage: null,
    subStepIndex: 0,
    toolCallCount: 0,
    synthesizedText: "",
  };
}

/** Read-only inputs of one runStream call; names are runStream's locals. */
export interface WorkerCallEnv {
  deps: StreamRunnerDeps;
  prepared: PreparedSubAgentCall;
  childRuntime: ResolvedModelRuntime;
  childSystem: string;
  childMessages: ModelMessage[];
  maxSteps: number;
  taskContext: TaskContext;
  /** `prepared.childProviderOptions ?? childRuntime.providerOptions` (typed as the latter, `any`). */
  childProviderOptions: ResolvedModelRuntime["providerOptions"];
  taskCaps: ReturnType<typeof getProviderCapabilities>;
  isExplore: boolean;
  subCallId: string;
  debugSubagent: boolean;
  debugLog: (message: string, context?: Record<string, unknown>) => void;
  configuredOutputTokens: number;
  childOutputBudget: ReturnType<typeof resolveMaxOutputTokensParam>;
  reservedOutputTokens: number;
  compactThreshold: number;
  compactKeepLast: number;
  subMessagesForCall: ModelMessage[];
  ownedToolActivities: Set<number>;
  toolsForCall: ToolSet;
  childModel: ReturnType<typeof withTransientProviderRetry>;
  onActivity?: (detail: string) => void;
  signal?: AbortSignal;
  progress?: { text: string; toolCalls: number };
}

/** Usage one StreamRunner instance recorded across its stream calls (FC3). */
export interface BilledUsage {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

/** Accessor over `StreamRunner.billedUsage`: it accumulates per runner, not per call. */
export interface WorkerBilling {
  get(): BilledUsage | undefined;
  set(usage: BilledUsage): void;
}

/** What runStream returns (was its inline return type). */
export interface WorkerRunResult {
  output: string;
  lastActivity: string;
  cancelled: boolean;
  assistantText: string;
  stalled?: boolean;
  /** Set when the failing-tool-loop guard terminated the turn; carries the reason. */
  failureLoop?: string;
  budgetExhausted?: boolean;
  incomplete?: string;
}
