// Measure, record and assert every prepared main-turn request (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md). `createPromptCapture`
// builds the `capturePromptBreakdown` closure runStreamAttempt calls once for the preflight
// and prepareStep calls for every step (tool-engine-step-seal). It is built after the call id
// and the history replay exist; building it has no side effects. assertRequestFitsContext
// runs LAST, after the request is recorded: it can throw inside prepareStep. Moved verbatim
// from runStreamAttempt. Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage } from "ai";
import type { resolveMaxOutputTokensParam } from "../providers/runtime.js";
import { assertRequestFitsContext, type createPromptMeasurer, recordPreparedRequest } from "./prompt-breakdown.js";
import type { HistoryReplay } from "./request-history.js";
import type { TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { assembleRequestSystem } from "./tool-engine-request.js";
import type { StreamCallState, TurnState } from "./tool-engine-state.js";

/** Values of the stream attempt the capture reads. */
export interface PromptCaptureContext {
  deps: MessageProcessorDeps;
  taskContext: TaskContext;
  measurePrompt: Awaited<ReturnType<typeof createPromptMeasurer>>;
  activeParts: ReturnType<typeof assembleRequestSystem>["activeParts"];
  playwrightGuidance: ToolEngineArgs["playwrightGuidance"];
  turnMaxOutputTokensParam: ReturnType<typeof resolveMaxOutputTokensParam>;
  historyReplay: HistoryReplay | undefined;
  _topCallId: string;
}

/** The attempt's `capturePromptBreakdown(messages, stepNumber?)`. */
export function createPromptCapture(
  turn: TurnState,
  stream: StreamCallState,
  cx: PromptCaptureContext,
): (messages: readonly ModelMessage[], stepNumber?: number) => void {
  const {
    deps,
    taskContext,
    measurePrompt,
    activeParts,
    playwrightGuidance,
    turnMaxOutputTokensParam,
    historyReplay,
    _topCallId,
  } = cx;
  return (messages: readonly ModelMessage[], stepNumber?: number) => {
    const measured = {
      ...measurePrompt(messages),
      ...activeParts.components,
      ...taskContext.measurements(messages, deps.executionRole),
      requestHistoryReusedChars: stream.historyReplayRestored ? 0 : (historyReplay?.savedChars ?? 0),
    };
    deps.setLastPromptBreakdown({
      ...measured,
      staticPrefixChars: activeParts.staticPrefix.length,
      dynamicSuffixChars: activeParts.dynamicSuffix.length,
      playwrightGuidanceChars: playwrightGuidance.length,
    });
    const contextWindow = turn.runtime.modelInfo?.contextWindow ?? 0;
    const blocked =
      contextWindow > 0 &&
      Number.isFinite(contextWindow) &&
      measured.estimatedInputTokens + Math.max(0, turnMaxOutputTokensParam.maxOutputTokens ?? 0) > contextWindow;
    if (stepNumber !== undefined || blocked)
      recordPreparedRequest(
        {
          sessionId: deps.session?.id,
          modelId: turn.runtime.modelId,
          callId: _topCallId,
          stepNumber: stepNumber ?? 0,
          requestPhase: stepNumber === undefined ? "preflight" : "step",
          contextWindowTokens: turn.runtime.modelInfo?.contextWindow ?? 0,
          reservedOutputTokens: turnMaxOutputTokensParam.maxOutputTokens,
          contextStage: taskContext.enabled ? taskContext.snapshot().stage : undefined,
          contextStageSource: taskContext.enabled ? taskContext.selectionSource : undefined,
        },
        { ...measured, contextBudgetBlocked: blocked ? 1 : 0 },
        measurePrompt.toolSchemas,
      );
    assertRequestFitsContext(
      measured.estimatedInputTokens,
      turn.runtime.modelInfo?.contextWindow ?? 0,
      turnMaxOutputTokensParam.maxOutputTokens,
    );
  };
}
