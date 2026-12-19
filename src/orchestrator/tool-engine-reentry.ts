// One job: decide whether a finished attempt runs again — after a forced pattern-loop halt, for
// the one empty-final recovery, to continue a reply cut by the output-token limit, or to re-steer
// a tool call the model wrote as text — and append the corrective message for that re-entry.
//
// Split out of runAttemptEpilogue (tool-engine-epilogue.ts, plan
// docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md); bodies moved verbatim, each
// wrapped to return `restart` where it re-entered and `next` where it fell through. The
// epilogue calls them at the same four points as before.
// Must not import tool-engine.ts or message-processor.ts.

import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { buildOutputLimitContinuationPrompt } from "./output-limit-continuation.js";
import {
  buildTextToolResteerMessage,
  type detectTextEmittedToolCall,
  parseLeakedToolCalls,
} from "./text-tool-call-detector.js";
import type { DrainOutcome, FinalizeContext } from "./tool-engine-finalize.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { logTelemetryFailure } from "./tool-engine-support.js";

/** `.catch` for closing the attempt's MCP clients before a re-entry: logged, never fatal. */
function closeMcpFailed(reentry: string): (err: unknown) => void {
  return (err) => {
    logger.warn("orchestrator", `closeMcp failed before the ${reentry} re-entry`, {
      error: err instanceof Error ? err.message : String(err),
    });
  };
}

/** A pattern-loop halt forced by the stopWhen loop detector re-runs the attempt. */
export async function reenterOnPatternLoop(
  turn: TurnState,
  attempt: AttemptState,
  cx: FinalizeContext,
): Promise<DrainOutcome> {
  const { stall } = cx;
  if (turn.patternLoopForceHalt) {
    turn.patternLoopForceHalt = false;
    try {
      const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      _ar?.emitEvent({
        t: "event",
        kind: "toast",
        level: "info",
        text: "vòng lặp tool được phát hiện — đang tự động tiêm prompt nhắc nhở để agent tự sửa đổi",
      });
    } catch (err) {
      // Best-effort toast: never blocks the re-entry.
      logTelemetryFailure("pattern_loop_toast", err);
    }
    stall.dispose();
    await attempt.closeMcp?.().catch(closeMcpFailed("pattern-loop"));
    return { kind: "restart" };
  }
  return { kind: "next" };
}

/** The one empty-final recovery -final-answer scheduled: append the recovery prompt and re-run. */
export async function reenterForEmptyFinal(
  turn: TurnState,
  attempt: AttemptState,
  cx: FinalizeContext,
): Promise<DrainOutcome> {
  const { deps, signal, turnModelId, stall } = cx;
  if (attempt.retryEmptyFinal && attempt.streamOk && !signal.aborted) {
    turn.emptyFinalRecoveries++;
    turn.textToolReSteerCount++;
    turn.emptyFinalSpentSteps += attempt.stepNumber + 1;
    deps.conversation.append(
      {
        role: "user",
        content:
          "[Final answer recovery] Your last attempt ended without a usable answer and its text-only synthesis emitted invalid tool markup. " +
          "Continue the original request from the completed tool evidence above. Do not repeat completed actions. " +
          "If further work is required, use the actual tool interface subject to its normal approvals; never write tool-call XML as text. " +
          "Otherwise give the user the verified result and remaining blockers." +
          attempt.suppressedMarkupIntent,
      },
      null,
    );
    attempt.suppressedMarkupIntent = "";
    if (deps.session)
      logInteraction(deps.session.id, "final_answer_recovery", {
        model: turnModelId,
        data: { attempt: turn.emptyFinalRecoveries, spentSteps: turn.emptyFinalSpentSteps },
      });
    stall.dispose();
    await attempt.closeMcp?.();
    return { kind: "restart" };
  }
  return { kind: "next" };
}

/** A reply cut by the output-token limit: ask the model to resume at the cut and re-run. */
export async function reenterForOutputLimit(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: FinalizeContext,
): Promise<DrainOutcome> {
  const { deps, signal, turnModelId, outputLimitContinuationCap, turnMaxOutputTokensParam } = cx;
  // Output-limit continuation: the reply was cut by maxOutputTokens
  // (finishReason "length") and is already persisted above. Ask the model
  // to resume from the exact cut point and re-run the attempt, so the
  // remaining text streams straight after the cut one. Same re-entry shape
  // as the text-tool re-steer below (in-memory user message + `continue`);
  // bounded per turn by outputLimitContinuationCap, after which the
  // finalize path appends a visible cut-off notice instead.
  if (stream._outputLimitAction === "continue" && attempt.streamOk && !signal.aborted) {
    turn.outputLimitContinuations++;
    deps.conversation.append(
      { role: "user", content: buildOutputLimitContinuationPrompt(attempt.assistantText) },
      null,
    );
    if (deps.session) {
      try {
        logInteraction(deps.session.id, "output_limit", {
          model: turnModelId,
          data: {
            action: "continue",
            attempt: turn.outputLimitContinuations,
            cap: outputLimitContinuationCap,
            maxOutputTokens: turnMaxOutputTokensParam.maxOutputTokens ?? null,
          },
        });
      } catch (err) {
        // Intentional ignore: telemetry must never break the turn; logged at debug.
        logTelemetryFailure("output_limit", err);
      }
    }
    try {
      const _oar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      _oar?.emitEvent({
        t: "event",
        kind: "toast",
        level: "info",
        text: `reply hit the output-token limit — continuing (${turn.outputLimitContinuations}/${outputLimitContinuationCap})`,
      });
    } catch (err) {
      // Best-effort toast: never blocks the re-entry.
      logTelemetryFailure("output_limit_toast", err);
    }
    await attempt.closeMcp?.().catch(closeMcpFailed("output-limit"));
    return { kind: "restart" };
  }
  return { kind: "next" };
}

/**
 * A tool call the model wrote as text: re-steer it (bounded by MAX_TEXT_TOOL_RESTEER), else
 * re-issue the parsed DSML intent, else warn that the action never ran (`next`: the attempt
 * then closes normally).
 */
export async function* reenterForTextToolCall(
  turn: TurnState,
  attempt: AttemptState,
  _textToolCall: ReturnType<typeof detectTextEmittedToolCall>,
  cx: FinalizeContext,
): AsyncGenerator<StreamChunk, DrainOutcome, unknown> {
  const { deps, turnModelId, MAX_TEXT_TOOL_RESTEER } = cx;
  // Tool-call-as-text leak: the model wrote a tool invocation as plain
  // text (wrong dialect) and made NO real tool call, so the action never
  // ran. Auto-recover ONCE: append a corrective message and re-run the
  // turn so the model can invoke the tool properly. The just-finished
  // (text-only) turn is already persisted above — the model sees its own
  // mistake plus the correction. Mirrors the proven phase-switch re-entry
  // (it also pushes to deps.messages then `continue`s); bounded by
  // MAX_TEXT_TOOL_RESTEER so a persistently-degrading model can't loop.
  if (_textToolCall.detected && attempt.streamOk && turn.textToolReSteerCount < MAX_TEXT_TOOL_RESTEER) {
    turn.textToolReSteerCount++;
    // Recover the model's INTENT from the leaked markup (DeepSeek-native
    // DSML carries the tool + args) so the corrective restates the exact
    // call — far more effective than a generic "use the tool" nudge.
    // Host-built, not persisted: seq null keeps the next reply's seq on the next reply.
    deps.conversation.append(
      {
        role: "user",
        content: buildTextToolResteerMessage(_textToolCall.tool, attempt.assistantText),
      },
      null,
    );
    if (deps.session) {
      try {
        logInteraction(deps.session.id, "text_tool_resteer", {
          model: turnModelId,
          data: { tool: _textToolCall.tool, attempt: turn.textToolReSteerCount },
        });
      } catch (err) {
        // Intentional ignore: telemetry must never break the turn; logged at debug.
        logTelemetryFailure("text_tool_resteer", err);
      }
    }
    {
      const _gar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      _gar?.emitEvent({
        t: "event",
        kind: "toast",
        level: "info",
        text: `model wrote a ${_textToolCall.tool} tool call as text — re-steering to use the tool interface`,
      });
    }
    await attempt.closeMcp?.().catch(closeMcpFailed("text-tool re-steer"));
    return { kind: "restart" };
  }

  // Re-steer exhausted: inject DSML intent as a user message so the
  // model re-issues the same calls via the real tool interface.
  if (_textToolCall.detected) {
    const _parsedDsml = attempt.assistantText ? parseLeakedToolCalls(attempt.assistantText) : [];
    if (_parsedDsml.length > 0 && turn.textToolReSteerCount < MAX_TEXT_TOOL_RESTEER) {
      turn.textToolReSteerCount++;
      const _intentStr = _parsedDsml
        .map(
          (c) =>
            `${c.name}(${Object.entries(c.args)
              .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
              .join(", ")})`,
        )
        .join("; ");
      deps.conversation.append(
        {
          role: "user",
          content: `[DSML intent: ${_intentStr} — re-issue via the tool interface now.]`,
        },
        null,
      );
      await attempt.closeMcp?.().catch(closeMcpFailed("DSML intent"));
      return { kind: "restart" };
    }
    // No parseable leaked call — surface the dead-end warning.
    yield {
      type: "content",
      content:
        `\n\n[⚠ The model wrote a \`${_textToolCall.tool}\` tool call as TEXT instead of invoking the tool, ` +
        "so that action did NOT run and this turn made no real progress. " +
        "Re-run the request (optionally with a more capable model) — the tool interface was not used.]\n",
    };
    const _gar2 = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _gar2?.emitEvent({
      t: "event",
      kind: "toast",
      level: "warn",
      text: `model emitted a ${_textToolCall.tool} tool call as text — action not executed`,
    });
  }
  return { kind: "next" };
}
