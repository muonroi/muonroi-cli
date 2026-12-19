// worker-call-state.ts — one job: hold the mutable state of ONE StreamRunner.runStream call.
//
// One object per call, created at the top of runStream. Field names are the call's former
// locals. The SDK callbacks (prepareStep, onStepFinish, onFinish, the stall watchdog) keep
// writing the object they closed over even when they fire late, so it is never reset in place.

import type { ModelMessage } from "ai";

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
  /** The last prompt the model saw (prepareStep) and how many response messages it covered. */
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
