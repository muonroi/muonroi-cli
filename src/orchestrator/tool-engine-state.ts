// Mutable state of one executeToolEngine turn (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md).
//
// Field names are byte-identical to the locals they replace so the moved code
// reads the same apart from the `turn.` / `attempt.` / `stream.` prefix.
// Arg-derived fields keep the arg's declared type (`ToolEngineArgs` is
// index-signature typed).
//
// Lifetimes — never reset one of these objects in place:
//   TurnState        ONCE per executeToolEngine call: every stream attempt, SDK
//                    callback and tool wrapper of the turn shares it (a
//                    `continue streamAttempt` must never reset these counters).
//   AttemptState     a NEW object per `streamAttempt` iteration.
//   StreamCallState  a NEW object per streamText call (one per attempt).
// SDK callbacks and tool execute wrappers of an abandoned streamText keep
// writing the objects of THEIR iteration, exactly as they wrote that
// iteration's `let` bindings before.
import type { ModelMessage } from "ai";
import type { ToolCall } from "../types/index";
import type { StartedJob } from "./dispatch-only-turn.js";
import type { OutputLimitAction } from "./output-limit-continuation.js";
import type { StallToolResult } from "./stall-rescue.js";
import type { SubAgentCapState } from "./sub-agent-cap.js";
import type { CompactionHysteresisState } from "./subagent-compactor.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";

export interface TurnState {
  runtime: ToolEngineArgs["runtime"];
  modelInfo: ToolEngineArgs["modelInfo"];
  stepRouterPhase: ToolEngineArgs["stepRouterPhase"];
  attemptedOverflowRecovery: ToolEngineArgs["attemptedOverflowRecovery"];
  patternLoopForceHalt: ToolEngineArgs["patternLoopForceHalt"];
  streamRetryCount: ToolEngineArgs["streamRetryCount"];
  patternLoopInjectCount: ToolEngineArgs["patternLoopInjectCount"];
  agentLoopDecisionCount: ToolEngineArgs["agentLoopDecisionCount"];
  textToolReSteerCount: ToolEngineArgs["textToolReSteerCount"];
  toolLimitAutoRecoverCount: number;
  conveneRunsThisTurn: number;
  remainingMainSteps: number;
  stallTriggered: boolean;
  stallRetryCount: number;
  midLoopStallRetryCount: number;
  outputLimitContinuations: number;
  emptyFinalRecoveries: number;
  emptyFinalSpentSteps: number;
  llmCallsThisTurn: number;
  _topLevelCapState: SubAgentCapState | null;
  readonly pendingSteers: ModelMessage[];
}

export interface AttemptState {
  assistantText: string;
  chunksThisAttempt: number;
  chunksThisStep: number;
  completedStepMessages: ModelMessage[];
  currentTurnFlowUsed: boolean;
  _assistantTextAtLastStep: number;
  reasoningPreview: string;
  encryptedReasoningHidden: boolean;
  streamOk: boolean;
  retryEmptyFinal: boolean;
  suppressedMarkupIntent: string;
  finalAnswerFailed: boolean;
  closeMcp: (() => Promise<void>) | undefined;
  disposeProviderWatchdog: (() => void) | undefined;
  stepNumber: number;
  readonly activeToolCalls: ToolCall[];
  readonly ownedToolActivities: Set<number>;
  stallErrorMessage: string;
  toolActivityExpired: boolean;
  readonly turnToolResults: StallToolResult[];
  phase1HadToolCalls: boolean;
  _pendingStructuredResponse: { taskType: string; data: Record<string, unknown> } | null;
  _pendingStructuredResponseLen: number;
}

export interface StreamCallState {
  responseToolCalled: boolean;
  _responseToolEmitCount: number;
  _lastFinishReason: string | null;
  _outputLimitAction: OutputLimitAction;
  _hardCapHit: boolean;
  hysteresisState: CompactionHysteresisState;
  compactConsultAskedThisTurn: boolean;
  historyReplayRestored: boolean;
  _noProgressHit: boolean;
  _dispatchEndTurn: { jobs: StartedJob[]; text: string } | null;
  _topTokenIndex: number;
  observedStepNumber: number;
}
