// One job: turn an attempt's drained response into the persisted turn — scrub it, get the
// final answer (-final-answer), decide the output limit, audit the answer (-answer-checks),
// append the footers / notice and appendCompletedTurn — or ask for one compact-and-retry on
// a context overflow. Also owns the post-drain contract (DrainOutcome, FinalizeContext) that
// -post-drain, -epilogue and -recovery share.
//
// Post-drain order in runStreamAttempt (tool-engine-attempt.ts): runPostDrainTransitions
// (-post-drain), finalizeResponse (here), runAttemptEpilogue (-epilogue). A phase returning
// `restart` re-runs the attempt (the old attempt-loop `continue`); `end` ends the turn.
// Split: docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md.
// Must not import tool-engine.ts or message-processor.ts.

import type { ModelMessage } from "ai";
import { scrubImagePayloadsInMessages } from "../providers/mcp-vision-bridge.js";
import { InputCeilingExceededError } from "../providers/model-gate";
import type { resolveMaxOutputTokensParam } from "../providers/runtime.js";
import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { isContextLimitError } from "./error-utils";
import {
  appendNoticeToFinalMessages,
  buildOutputLimitNotice,
  decideOutputLimitAction,
} from "./output-limit-continuation.js";
import { sanitizeModelMessages } from "./reasoning";
import type { TaskContext } from "./task-context.js";
import { runFinalAnswerChecks } from "./tool-engine-answer-checks.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";
import { synthesizeFinalAnswer } from "./tool-engine-final-answer.js";
import { rewriteSafetyApprovedToolResults } from "./tool-engine-history.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import type { StreamPartContext } from "./tool-engine-stream-parts.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import type { resolveTurnStepLimits } from "./tool-loop-cap.js";

/** What the attempt does after a post-drain phase: go on, restart the attempt, or end the turn. */
export type DrainOutcome = { kind: "next" } | { kind: "restart" } | { kind: "end" };

/** The stream-part context plus the turn constants the post-drain phases read. */
export interface FinalizeContext extends StreamPartContext {
  COUNCIL_MAX_CONVENES_PER_TURN: number;
  explicitLimitNotice: string;
  _toolsAreEmpty: boolean;
  MAX_TEXT_TOOL_RESTEER: ToolEngineArgs["MAX_TEXT_TOOL_RESTEER"];
  _stepLimits: ReturnType<typeof resolveTurnStepLimits>;
  outputLimitContinuationCap: number;
  isChitchat: ToolEngineArgs["isChitchat"];
  taskContext: TaskContext;
  turnMaxOutputTokensParam: ReturnType<typeof resolveMaxOutputTokensParam>;
  _ceilingHit: ToolEngineArgs["_ceilingHit"];
  _hasResponseTools: ToolEngineArgs["_hasResponseTools"];
  taskHash: ToolEngineArgs["taskHash"];
  turnStartMs: ToolEngineArgs["turnStartMs"];
  routerStore: ToolEngineArgs["routerStore"];
  _debugOn: ToolEngineArgs["_debugOn"];
  _debugTurnId: ToolEngineArgs["_debugTurnId"];
  _debugSteps: ToolEngineArgs["_debugSteps"];
  _pilEnrichmentDeltaSnapshot: ToolEngineArgs["_pilEnrichmentDeltaSnapshot"];
  provider: ToolEngineArgs["provider"];
  system: ToolEngineArgs["system"];
}

/**
 * Reads the drained response and persists the turn: F6 final-answer synthesis (or the
 * dispatch / pending-review / explicit-limit closers), the output-limit decision, the
 * grounding and host checks with their footers, and appendCompletedTurn. A context
 * overflow before any text asks for one compact-and-retry (`restart`).
 */
export async function* finalizeResponse(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: FinalizeContext,
): AsyncGenerator<StreamChunk, DrainOutcome, unknown> {
  const { deps, signal, userModelMessage, result, turnModelId, outputLimitContinuationCap, turnMaxOutputTokensParam } =
    cx;
  try {
    const response = await result.response;
    if (!signal.aborted) {
      // Scrub oversized base64 image payloads from tool-result parts
      // BEFORE persisting. The vision bridge above only modified the
      // transient `tr` shown to the user — `response.messages` from
      // the AI SDK still carries the full base64 (e.g. Playwright
      // screenshot, ~1.5MB). Persisting that lets it accumulate and
      // overflow the model's context on subsequent turns.
      const scrubbed = rewriteSafetyApprovedToolResults(scrubImagePayloadsInMessages(response.messages));

      const _f6SynthesisText = yield* synthesizeFinalAnswer(turn, attempt, stream, scrubbed, cx);

      // Output limit: the final step stopped on finishReason "length"
      // (the provider ran out of maxOutputTokens, usually mid-sentence).
      // Decide now — before the grounding footnote, which must not land
      // between the cut text and its continuation. An answer that came
      // from a response tool or the F6 synthesis is already complete.
      stream._outputLimitAction = decideOutputLimitAction({
        finishReason: stream._lastFinishReason,
        answeredElsewhere: stream.responseToolCalled || _f6SynthesisText !== null,
        continuations: turn.outputLimitContinuations,
        cap: turn.remainingMainSteps > 0 ? outputLimitContinuationCap : 0,
      });

      const _hostFooters = yield* runFinalAnswerChecks(attempt, stream, scrubbed, cx);

      const _finalMessages = sanitizeModelMessages(scrubbed) as ModelMessage[];
      if (_f6SynthesisText !== null) {
        _finalMessages.push({
          role: "assistant",
          content: _f6SynthesisText,
        } as ModelMessage);
      }
      for (const _footer of _hostFooters) appendNoticeToFinalMessages(_finalMessages, _footer);
      // Out of continuations (or disabled): never let a cut reply pass
      // as finished. The notice goes into the persisted messages too —
      // the TUI re-renders the transcript from them when the turn ends.
      if (stream._outputLimitAction === "notice") {
        const _notice = buildOutputLimitNotice({
          maxOutputTokens: turnMaxOutputTokensParam.maxOutputTokens,
          continuations: turn.outputLimitContinuations,
        });
        attempt.assistantText += _notice;
        yield { type: "content", content: _notice };
        appendNoticeToFinalMessages(_finalMessages, _notice);
        try {
          if (deps.session) {
            logInteraction(deps.session.id, "output_limit", {
              model: turnModelId,
              data: {
                action: "notice",
                continuations: turn.outputLimitContinuations,
                maxOutputTokens: turnMaxOutputTokensParam.maxOutputTokens ?? null,
              },
            });
          }
        } catch (err) {
          // Intentional ignore: telemetry must never break the turn; logged at debug.
          logTelemetryFailure("output_limit", err);
        }
      }
      deps.appendCompletedTurn(userModelMessage, _finalMessages);
      attempt.streamOk = true;
    }
  } catch (responseError: unknown) {
    // H4: recover from an input-overflow error via compact-and-retry-once.
    // The `!assistantText.trim()` guard applies only to provider
    // context-limit errors (which fire before any text streams). The gate's
    // typed InputCeilingExceededError trips at a LATE step, AFTER text has
    // already streamed, so it must recover regardless of assistantText.
    const isCeilingError = responseError instanceof InputCeilingExceededError;
    if (
      !turn.attemptedOverflowRecovery &&
      turn.modelInfo &&
      isContextLimitError(responseError) &&
      (isCeilingError || !attempt.assistantText.trim())
    ) {
      turn.attemptedOverflowRecovery = true;
      return { kind: "restart" };
    }
  }
  return { kind: "next" };
}
