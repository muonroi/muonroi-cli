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
// `newAttemptState()` / `newStreamCallState()` build those fresh objects (the literals
// moved verbatim from runStreamAttempt, docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md).
// SDK callbacks and tool execute wrappers of an abandoned streamText keep
// writing the objects of THEIR iteration, exactly as they wrote that
// iteration's `let` bindings before.
import type { ModelMessage } from "ai";
import type { ToolCall } from "../types/index";
import type { StartedJob } from "./dispatch-only-turn.js";
import type { OutputLimitAction } from "./output-limit-continuation.js";
import type { StallToolResult } from "./stall-rescue.js";
import { STALL_ERROR_MESSAGE } from "./stall-watchdog.js";
import type { SubAgentCapState } from "./sub-agent-cap.js";
import { type CompactionHysteresisState, initCompactionHysteresisState } from "./subagent-compactor.js";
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

/**
 * One top-level prepareStep call's view of the step (attempt split): built by
 * beginStep, read by every later stage. `envelopeChars`, `compacted` and `coalesced`
 * are set by the compaction stage before any reader runs.
 */
export interface StepCx {
  sn: number;
  stepMessages: ModelMessage[];
  mirrorNote: string;
  stripped: ModelMessage[];
  stickyAttach: (msgs: ModelMessage[], note: string) => ModelMessage[];
  hasPreserve: boolean;
  keepToolIds: string[];
  currentTurnToolIds: string[];
  envelopeChars: number;
  compacted: ModelMessage[];
  coalesced: ModelMessage[];
}

/** A fresh AttemptState: one per stream attempt (moved from runStreamAttempt). */
export function newAttemptState(): AttemptState {
  return {
    assistantText: "",
    // Count of stream parts received in THIS attempt. Stays 0 only when the
    // provider never sent a first byte → the safe-to-re-prompt stall case.
    chunksThisAttempt: 0,
    // Count of stream parts received since the last step boundary (reset in
    // prepareStep). Distinguishes a mid-loop dead socket (a single step's
    // request got zero bytes while every prior step completed) from a stall
    // that interrupted text mid-generation. See shouldContinueAfterMidLoopStall.
    chunksThisStep: 0,
    completedStepMessages: [],
    // SDK onStepFinish can precede consumption/persistence of fullStream tool-call chunks.
    // Only a completed result from an exposed native Flow tool establishes ownership here.
    currentTurnFlowUsed: false,
    // Tracks where `assistantText` was at the previous step boundary so
    // `onStepFinish` can compute the text emitted within the just-finished
    // step (input to the self-repetition detector).
    _assistantTextAtLastStep: 0,
    reasoningPreview: "",
    encryptedReasoningHidden: false,
    streamOk: false,
    retryEmptyFinal: false,
    // Call(s) recoverable from the markup the tool-markup guard suppressed in a text-only
    // synthesis (session 7f24048ad75d 04:04:24: a whole `task` call arrived as text).
    suppressedMarkupIntent: "",
    finalAnswerFailed: false,
    closeMcp: undefined,
    disposeProviderWatchdog: undefined,
    stepNumber: -1,
    activeToolCalls: [],
    ownedToolActivities: new Set<number>(),
    stallErrorMessage: STALL_ERROR_MESSAGE,
    toolActivityExpired: false,
    // Capped digest of tool outputs gathered this attempt — fuels the
    // best-effort answer rescue if the stream stalls mid-turn (see
    // stall-rescue.ts). Reset per attempt; only the most recent results win.
    turnToolResults: [],
    // SAMR: track whether Phase 1 produced tool calls
    phase1HadToolCalls: false,
    // A turn must surface exactly ONE final structured answer. Cheap
    // models sometimes emit the response tool MORE THAN ONCE in a single
    // step (session 9b1b39bf4dc6: grok emitted respond_general twice —
    // a 278-char "I must read the code" hedge, then the 3782-char real
    // answer — both in one step). Yielding each inline appends two
    // stacked structured_response blocks and shows the hedge first.
    // Instead we BUFFER the response-tool payloads and yield only the
    // most complete one (longest serialized data) after the stream
    // drains — robust to either ordering (hedge-then-answer or
    // answer-then-summary).
    _pendingStructuredResponse: null,
    _pendingStructuredResponseLen: -1,
  };
}

/** A fresh StreamCallState: one per streamText call (moved from runStreamAttempt). */
export function newStreamCallState(): StreamCallState {
  return {
    responseToolCalled: false,
    _responseToolEmitCount: 0,
    // Capture finishReason so we can surface "round cap hit" as a visible
    // toast — without this, the agent silently stops mid-flight when
    // stepCountIs(maxToolRounds) fires and the user sees the TUI freeze
    // (session 7dcf8fd7d6a4 hit exactly 100 rounds → looked like a crash).
    _lastFinishReason: null,
    // Output-limit handling decided once the stream drained (see the
    // `_finalMessages` assembly below); acted on after the turn is persisted.
    _outputLimitAction: "none",
    // F3b — track hard cap hit for visible toast after stream ends.
    _hardCapHit: false,
    hysteresisState: initCompactionHysteresisState(),
    // C3 — "ask before an automatic compaction" is a ONE-SHOT per turn.
    // Same scope as hysteresisState above (this block runs once per
    // streamText turn). Prior art for why this must be gated rather than
    // fired per step: the identity contract in subagent-compactor.ts, where
    // a no-op returning a fresh array made a note fire on every step.
    compactConsultAskedThisTurn: false,
    historyReplayRestored: false,
    _noProgressHit: false,
    // S1b (R30) — end the turn without the closing model call only when the
    // model asked for it (endTurn:true on a dispatch-only step; see
    // dispatch-only-turn.ts). Only where a finished job is guaranteed to
    // wake the agent again: orchestrator role, TUI running the auto-wake
    // poll, auto-wake on. Set by dynamicStopWhen, read by the F6 block.
    // `hasWakePoll` is the per-agent half of that guarantee (the TUI main
    // agent only); the same predicate gates the `endTurn` tool schema, so an
    // agent that cannot be woken never sees the flag.
    _dispatchEndTurn: null,
    _topTokenIndex: 0,
    observedStepNumber: -1,
  };
}
