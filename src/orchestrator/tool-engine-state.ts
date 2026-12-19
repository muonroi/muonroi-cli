// Mutable state of one executeToolEngine turn (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md).
//
// Field names are byte-identical to the locals they replace so the moved code
// reads the same apart from the `turn.` prefix. Arg-derived fields keep the
// arg's declared type (`ToolEngineArgs` is index-signature typed).
//
// TurnState is created ONCE per executeToolEngine call: every stream attempt,
// SDK callback and tool wrapper of the turn shares it (a `continue streamAttempt`
// must never reset these counters).
import type { ModelMessage } from "ai";
import type { SubAgentCapState } from "./sub-agent-cap.js";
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
