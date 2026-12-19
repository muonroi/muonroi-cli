// One job: make sure a drained attempt has a final answer — the F6 synthesis call or a host
// closer (dispatch status line, pending plan review, explicit step limit) — else choose between
// one empty-final recovery and the visible failure notice.
//
// Split out of tool-engine-finalize.ts (docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md);
// the body moved verbatim. finalizeResponse calls it before deciding the output limit.
// Must not import tool-engine.ts or message-processor.ts.

import { ToolCallMarkupLeakError } from "../providers/tool-markup-guard.js";
import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { buildDispatchStatusLine, type StartedJob } from "./dispatch-only-turn.js";
import { forcedFinalize } from "./scope-ceiling.js";
import { detectReplyLanguageHint } from "./stall-rescue.js";
import { describeLeakedToolCalls } from "./text-tool-call-detector.js";
import type { FinalizeContext } from "./tool-engine-finalize.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { hasPendingPlanReview, logTelemetryFailure } from "./tool-engine-support.js";

/**
 * F6: when the drained response ended without final text, produce one and log f6_synthesis.
 * Returns the text the host added to the answer, or null when the model's own answer stands.
 */
export async function* synthesizeFinalAnswer(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  scrubbed: Awaited<FinalizeContext["result"]["response"]>["messages"],
  cx: FinalizeContext,
): AsyncGenerator<StreamChunk, string | null, unknown> {
  const {
    deps,
    signal,
    userMessage,
    turnModelId,
    _topMessagesForCall,
    systemForModel,
    providerOpts,
    explicitLimitNotice,
    _toolsAreEmpty,
    MAX_TEXT_TOOL_RESTEER,
    _stepLimits,
    _ceilingHit,
  } = cx;
  // Phase 5 F6 — synthesis step when stream ended without a final
  // text response. Cheap models (DeepSeek V4 Flash) frequently
  // emit only tool-calls in their last step and stop, leaving the
  // user staring at "Here's the summary:..." truncation that
  // required a manual "tiếp tục" turn-2 to coax out. Detect that
  // shape and inject ONE forcedFinalize call (same path as 4B
  // ceiling-hit) so the answer arrives on turn 1.
  //
  // Skip when 4B ceiling already triggered its own forcedFinalize
  // below — running both would double-bill and duplicate text.
  let _f6SynthesisText: string | null = null;
  // Assigned inside the dynamicStopWhen closure, which TS flow analysis does not see.
  const _dispatchedEndTurn = stream._dispatchEndTurn as { jobs: StartedJob[]; text: string } | null;
  const _f6LastMsg = scrubbed.at(-1);
  const _f6LastRole = _f6LastMsg?.role ?? "none";
  let _f6Outcome:
    | "skip_ceiling"
    | "skip_has_text"
    | "skip_response_tool"
    | "skip_explicit_limit"
    | "pending_review"
    | "dispatch_end_turn"
    | "fired_empty"
    | "fired_text"
    | "error" = "skip_ceiling";
  let _f6Elapsed = 0;
  let _f6ChunkChars = 0;
  let _f6Error: string | null = null;
  let _f6MarkupFailure = false;
  // A response tool already produced the final structured answer —
  // F6 synthesis would duplicate it as prose. Skip entirely. With
  // the stopWhen terminal-halt above, the turn now ends right after
  // the response tool (last scrubbed message is the response
  // tool-result, role "tool"), which would otherwise trip the
  // _needsSynthesis "ended on a tool" branch and double-respond.
  if (stream.responseToolCalled) {
    _f6Outcome = "skip_response_tool";
  } else if (!_ceilingHit) {
    const _needsSynthesis = (() => {
      if (!_f6LastMsg) return false;
      if (_f6LastMsg.role === "tool") return true;
      if (_f6LastMsg.role !== "assistant") return false;
      const _c = _f6LastMsg.content;
      if (typeof _c === "string") return !_c.trim();
      if (!Array.isArray(_c)) return false;
      return !(_c as Array<Record<string, unknown>>).some(
        (p) => p && p.type === "text" && typeof p.text === "string" && (p.text as string).trim().length > 0,
      );
    })();
    if (!_needsSynthesis) {
      _f6Outcome = "skip_has_text";
    } else if (_dispatchedEndTurn && _f6LastMsg?.role === "tool") {
      // S1b (R30) — the model ended its turn with endTurn:true on a
      // dispatch-only step. Its own same-step text (already streamed
      // and in `scrubbed`) is the answer; only when it wrote none does
      // the host add a status line from the launch receipts.
      _f6Outcome = "dispatch_end_turn";
      if (!_dispatchedEndTurn.text.trim()) {
        const status = buildDispatchStatusLine(
          _dispatchedEndTurn.jobs,
          detectReplyLanguageHint(userMessage) === "Vietnamese",
        );
        _f6SynthesisText = status;
        const content = attempt.assistantText.length ? `\n\n${status}` : status;
        attempt.assistantText += content;
        yield { type: "content", content };
      }
    } else if (await hasPendingPlanReview(_f6LastMsg)) {
      // FLOW intentionally paused for a background job. The receipt is
      // enough to close this turn without a provider call or a verdict.
      const pending =
        detectReplyLanguageHint(userMessage) === "Vietnamese"
          ? "Đã gửi plan đi review ở nền. FLOW đang chờ kết quả review."
          : "Plan review is running in the background. FLOW is waiting for the review result.";
      _f6SynthesisText = pending;
      _f6Outcome = "pending_review";
      const content = attempt.assistantText.length ? `\n\n${pending}` : pending;
      attempt.assistantText += content;
      yield { type: "content", content };
    } else if (turn.remainingMainSteps === 0) {
      _f6Outcome = "skip_explicit_limit";
      _f6SynthesisText = explicitLimitNotice;
      attempt.assistantText += explicitLimitNotice;
      yield { type: "content", content: explicitLimitNotice };
    } else {
      const _f6Start = Date.now();
      try {
        turn.remainingMainSteps--;
        const _ff = await forcedFinalize({
          model: turn.runtime.model,
          messages: [..._topMessagesForCall, ...scrubbed] as unknown[],
          system: typeof systemForModel === "string" ? systemForModel : undefined,
          providerOptions: providerOpts,
        });
        _f6Elapsed = Date.now() - _f6Start;
        _f6ChunkChars = (_ff.text ?? "").length;
        if (_ff.text.trim()) {
          _f6SynthesisText = _ff.text;
          attempt.assistantText += _ff.text;
          yield { type: "content", content: _ff.text };
          _f6Outcome = "fired_text";
        } else {
          _f6Outcome = "fired_empty";
        }
      } catch (_err) {
        _f6Elapsed = Date.now() - _f6Start;
        _f6Outcome = "error";
        _f6Error = (_err as Error)?.message?.slice(0, 200) ?? String(_err).slice(0, 200);
        _f6MarkupFailure = _err instanceof ToolCallMarkupLeakError;
        if (_err instanceof ToolCallMarkupLeakError) {
          attempt.suppressedMarkupIntent = describeLeakedToolCalls(_err.suppressed);
        }
        logger.file("warn", "orchestrator", "Final synthesis failed", {
          error: _f6Error,
          sessionId: deps.session?.id,
        });
      }
    }
  }
  if ((_f6Outcome === "error" || _f6Outcome === "fired_empty") && !signal.aborted) {
    attempt.retryEmptyFinal =
      turn.remainingMainSteps > 0 &&
      _f6MarkupFailure &&
      !_toolsAreEmpty &&
      turn.emptyFinalRecoveries < 1 &&
      turn.textToolReSteerCount < MAX_TEXT_TOOL_RESTEER &&
      !stream._hardCapHit &&
      !stream._noProgressHit &&
      !_ceilingHit &&
      stream._lastFinishReason !== "length" &&
      attempt.stepNumber + 1 < _stepLimits.softCap &&
      attempt.stepNumber + 1 < _stepLimits.hardCap;
    // Output-token truncation has its own bounded continuation below.
    if (!attempt.retryEmptyFinal && stream._lastFinishReason !== "length") {
      attempt.finalAnswerFailed = true;
      const notice =
        "\n\n[Task incomplete: the model did not produce a usable final answer. Completed tool results have been retained. Retry the request or switch model.]";
      _f6SynthesisText = notice;
      attempt.assistantText += notice;
      yield { type: "content", content: notice };
      if (deps.session)
        logInteraction(deps.session.id, "final_answer_failure", {
          model: turnModelId,
          data: {
            outcome: _f6Outcome,
            markupFailure: _f6MarkupFailure,
            recoveries: turn.emptyFinalRecoveries,
            completedToolCalls: attempt.activeToolCalls.length,
          },
        });
    }
  }
  try {
    if (deps.session) {
      logInteraction(deps.session.id, "f6_synthesis", {
        data: {
          outcome: _f6Outcome,
          lastMsgRole: _f6LastRole,
          elapsedMs: _f6Elapsed,
          chars: _f6ChunkChars,
          error: _f6Error,
          ceilingHit: _ceilingHit,
          scrubbedLen: scrubbed.length,
          recoveryScheduled: attempt.retryEmptyFinal,
          ...(_f6Outcome === "dispatch_end_turn" && _dispatchedEndTurn
            ? {
                dispatchedJobs: _dispatchedEndTurn.jobs.map((job) => job.id),
                hostStatusLine: !_dispatchedEndTurn.text.trim(),
              }
            : {}),
        },
      });
    }
  } catch (err) {
    // Intentional ignore: telemetry must never break the turn; logged at debug.
    logTelemetryFailure("f6_synthesis", err);
  }
  return _f6SynthesisText;
}
