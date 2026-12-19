// Post-drain phases of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): what runs after the
// fullStream drained, up to persisting the turn. Each phase returns a DrainOutcome;
// runStreamAttempt (tool-engine-attempt.ts) maps `restart` to its own `restart`
// (the old attempt-loop `continue`) and `end` to `done`. Bodies moved verbatim:
// `continue` -> `return { kind: "restart" }`, `return` -> `return { kind: "end" }`.
// Must not import tool-engine.ts or message-processor.ts.

import type { ModelMessage } from "ai";
import { routeFeedback } from "../ee/bridge.js";
import type { StopHookInput } from "../hooks/types";
import { getModelInfo } from "../models/registry.js";
import { normalizeStructuredResponseTaskType } from "../pil/index.js";
import { taskTypeToTier } from "../pil/task-tier-map.js";
import { scrubImagePayloadsInMessages } from "../providers/mcp-vision-bridge.js";
import { InputCeilingExceededError } from "../providers/model-gate";
import type { resolveMaxOutputTokensParam } from "../providers/runtime.js";
import { ToolCallMarkupLeakError } from "../providers/tool-markup-guard.js";
import { reportRouteOutcome } from "../router/decide.js";
import { statusBarStore } from "../state/status-bar-store.js";
import { recordTurnTrace, type TurnTrace } from "../state/turn-trace.js";
import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import {
  buildCompletionFooter,
  checkCompletionClaim,
  findCompletionClaim,
  latestOpenTodos,
} from "./completion-check.js";
import { consumeCouncilConvene, hasPendingCouncilConvene, peekCouncilConveneToolCallId } from "./council-request.js";
import { buildDispatchStatusLine, type StartedJob } from "./dispatch-only-turn.js";
import { stripDsmlMarkup } from "./dsml-markup.js";
import { isContextLimitError } from "./error-utils";
import { buildGroundingFootnote, findUnverifiedClaims } from "./grounding-check.js";
import {
  appendNoticeToFinalMessages,
  buildOutputLimitContinuationPrompt,
  buildOutputLimitNotice,
  decideOutputLimitAction,
} from "./output-limit-continuation.js";
import { sanitizeModelMessages } from "./reasoning";
import { forcedFinalize } from "./scope-ceiling.js";
import { detectReplyLanguageHint } from "./stall-rescue.js";
import type { TaskContext } from "./task-context.js";
import {
  buildTextToolResteerMessage,
  describeLeakedToolCalls,
  detectTextEmittedToolCall,
  parseLeakedToolCalls,
} from "./text-tool-call-detector.js";
import { runConveneCouncil, spliceConveneToolResult } from "./tool-engine-council.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";
import { rewriteSafetyApprovedToolResults } from "./tool-engine-history.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import type { StreamPartContext } from "./tool-engine-stream-parts.js";
import { hasPendingPlanReview, hookFailed, logTelemetryFailure, postTurnCompactFailed } from "./tool-engine-support.js";
import type { resolveTurnStepLimits } from "./tool-loop-cap.js";
import {
  buildVerificationFootnote,
  checkVerificationClaims,
  outcomesFromMessages,
  recordVerifications,
} from "./verification-claims.js";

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
 * After the stream drained: run a convene_council the step queued (or its loop guard),
 * hand a SAMR phase-1 tool step to phase 2, surface the buffered response-tool answer,
 * and end an aborted turn. `restart` = the old `continue` of the attempt loop.
 */
export async function* runPostDrainTransitions(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: FinalizeContext,
): AsyncGenerator<StreamChunk, DrainOutcome, unknown> {
  const { deps, signal, observer, userModelMessage, userMessage, pilCtx, result, COUNCIL_MAX_CONVENES_PER_TURN } = cx;
  // ─── convene_council consumption ───────────────────────────────
  // The convene_council tool queued a request during THIS step's execute().
  // Consume it here in the OUTER loop after every stream drain — NOT solely
  // via dynamicStopWhen, because a phase-1 SAMR step ends on stepCountIs(1)
  // and never evaluates the stop hook (design-debate BUG 2). Runs the
  // council autonomously (suppressPreDebateCards + suppressPostDebate: no
  // blocking card before the debate, no decision surface after it — no
  // card, no continuation), splices the synthesis into the
  // convene tool_result, grafts into deps.messages, and restarts the step
  // so the model reads the conclusion as the tool result and continues.
  if (hasPendingCouncilConvene()) {
    if (stream.responseToolCalled) {
      // The same step also emitted a terminal respond_* answer — the model
      // is done; discard the convene request rather than override the
      // answer (design-debate BUG 1: never let the flag leak across turns).
      consumeCouncilConvene();
      logger.warn("orchestrator", "convene: discarded — step also emitted a terminal response tool");
    } else {
      const pendingId = peekCouncilConveneToolCallId();
      let conveneResponse: Awaited<typeof result.response> | null = null;
      try {
        conveneResponse = await result.response;
      } catch (err) {
        logger.error("orchestrator", "convene: failed to read response.messages", {
          error: (err as Error)?.message,
        });
      }
      // BUG 3 guard: only run council when the pending convene toolCallId is
      // a recorded tool-result in THIS drain's messages — else a nested
      // frame's convene call would be wrongly consumed by this loop.
      const belongsHere =
        !!conveneResponse &&
        !!pendingId &&
        conveneResponse.messages.some(
          (m: { role?: string; content?: unknown }) =>
            m?.role === "tool" &&
            Array.isArray(m.content) &&
            (m.content as Array<{ type?: string; toolCallId?: string }>).some(
              (p) => p?.type === "tool-result" && p?.toolCallId === pendingId,
            ),
        );
      if (belongsHere && conveneResponse) {
        const req = consumeCouncilConvene();
        // Loop guard: a second convene in the SAME turn short-circuits —
        // do NOT pay for another council. Splice a non-binding suggestion
        // pointing the model at the synthesis already in the transcript so
        // it responds (or asks the user) instead of re-convening forever.
        if (turn.conveneRunsThisTurn >= COUNCIL_MAX_CONVENES_PER_TURN) {
          logger.warn("orchestrator", "convene: loop guard hit — suppressing re-convene", {
            conveneRunsThisTurn: turn.conveneRunsThisTurn,
            cap: COUNCIL_MAX_CONVENES_PER_TURN,
          });
          const suggestion =
            "[The council already convened this turn — its synthesis is in the transcript above. " +
            "Do NOT convene again for the same question. Use that synthesis now: give the user your " +
            "recommendation, or call ask_user if you need their go-ahead before implementing.]";
          const { messages: guardSpliced, replaced: guardReplaced } = spliceConveneToolResult(
            conveneResponse.messages as Array<{ role: string; content?: unknown }>,
            req?.toolCallId ?? null,
            suggestion,
          );
          if (!guardReplaced) {
            logger.warn("orchestrator", "convene: loop-guard splice found no matching toolCallId", {
              toolCallId: req?.toolCallId ?? null,
            });
          }
          const guardNewMsgs = guardSpliced.slice(deps.messages.length);
          for (const msg of guardNewMsgs) deps.conversation.append(msg as ModelMessage, null);
          return { kind: "restart" }; // re-enter with the suggestion as the tool result
        }
        turn.conveneRunsThisTurn++;
        yield { type: "content", content: "\n[Convening the council…]\n" };
        // Filter the terminal `done` runCouncilV2 emits on its
        // non-continuation path (orchestrator.ts ~2274): letting it through
        // would finalize the UI turn BEFORE we restart streamText below, so
        // the model's post-council continuation would be orphaned/invisible
        // (live-caught: council ran, synthesis produced, but no final answer
        // rendered). We continue the SAME turn ourselves via the splice +
        // `continue` restart, so the council's `done` must not propagate.
        const { synthesis, spliceValue } = yield* runConveneCouncil(deps, userMessage, {
          observer,
          userModelMessage,
          // Gate A — thread the main turn's already-classified scope so
          // runCouncil skips a redundant self-classify round-trip.
          externalTopic: pilCtx.scopeKind === "external",
          reason: req?.reason ?? undefined,
        });
        if (!synthesis || synthesis.trim().length === 0) {
          logger.warn("orchestrator", "convene: council returned no synthesis", { reason: req?.reason ?? null });
        }
        const { messages: spliced, replaced } = spliceConveneToolResult(
          conveneResponse.messages as Array<{ role: string; content?: unknown }>,
          req?.toolCallId ?? null,
          spliceValue,
        );
        if (!replaced) {
          logger.warn("orchestrator", "convene: tool_result splice found no matching toolCallId", {
            toolCallId: req?.toolCallId ?? null,
          });
        }
        // Graft the new messages (assistant tool-call + spliced tool-result)
        // into deps.messages, then restart the step so the model reads the
        // synthesis as the convene tool's result (SAMR restart precedent).
        const newMsgs = spliced.slice(deps.messages.length);
        for (const msg of newMsgs) deps.conversation.append(msg as ModelMessage, null);
        return { kind: "restart" }; // re-enter the loop with the spliced history
      }
    }
  }

  // ─── SAMR Phase 1 → Phase 2 transition ─────────────────────────
  // Phase 1 (premium model) produced tool calls but the SDK stopped
  // before executing them (stopWhen: stepCountIs(1)). Append the
  // assistant message to deps.messages and restart the loop with
  // the fast execution model. Phase 2's streamText call will see
  // the pending tool calls and execute them automatically.
  //
  // EXCEPT when Phase 1 emitted a response tool: a `respond_*` call IS
  // the terminal structured answer (identity execute), not work to hand
  // to Phase 2. Transitioning here would (a) skip the structured_response
  // yield below — the answer never reaches the TUI — and (b) append a
  // dangling assistant tool-call WITHOUT its tool-result (only assistant
  // msgs are pushed), corrupting Phase 2's history. Fall through instead
  // so the buffered answer is yielded + persisted on this turn.
  if (
    turn.stepRouterPhase === "phase1" &&
    attempt.phase1HadToolCalls &&
    !stream.responseToolCalled &&
    turn.remainingMainSteps > 0
  ) {
    try {
      const phase1Response = await result.response;
      // Append only new messages (assistant message with tool calls)
      const newMsgs = phase1Response.messages.slice(deps.messages.length);
      for (const msg of newMsgs) {
        if (msg.role === "assistant") {
          deps.conversation.append(msg, null);
        }
      }
    } catch {
      // If response extraction fails, fall through to normal completion
    }
    turn.stepRouterPhase = "phase2";
    return { kind: "restart" }; // Re-enter while loop with Phase 2 (fast) model
  }

  // Surface the single most-complete response-tool answer buffered
  // during the stream (see _pendingStructuredResponse). Yielding here —
  // once, after the stream drained and after the Phase 1 transition —
  // collapses any duplicate response-tool emissions in the turn into a
  // single structured_response block for the UI.
  if (attempt._pendingStructuredResponse) {
    // Schema-mismatch normalization: when the model calls a typed
    // respond_<task> (e.g. respond_analyze) but sends a payload shaped
    // like respond_general ({ response: "..." } without schema-specific
    // fields like `findings`), the TUI typed renderer renders an empty
    // box. Normalize taskType to 'general' so the plain-markdown
    // renderer is used. See normalizeStructuredResponseTaskType() docs.
    // Session 48d22fe436f6: respond_analyze({ response: "..." }) →
    // analyze renderer showed empty findings list → answer swallowed.
    const _normalizedType = normalizeStructuredResponseTaskType(
      attempt._pendingStructuredResponse.taskType,
      attempt._pendingStructuredResponse.data,
    );
    if (_normalizedType !== attempt._pendingStructuredResponse.taskType) {
      attempt._pendingStructuredResponse = {
        taskType: _normalizedType,
        data: attempt._pendingStructuredResponse.data,
      };
    }
    yield {
      type: "structured_response" as StreamChunk["type"],
      structuredResponse: attempt._pendingStructuredResponse,
    };
    // Ensure DB has the answer as assistant row even if later _finalMessages
    // or buildChatEntries path drops the tool-call-only assistant (sanitize,
    // response-tool terminal, vision bridge, sub-delegate). Prevents TUI
    // "flashed then vanished" on finalizeActiveTurn + getChatEntries().
    if (deps.session) {
      try {
        const _d = attempt._pendingStructuredResponse.data as { response?: unknown };
        const _ans =
          typeof _d.response === "string" ? _d.response : JSON.stringify(attempt._pendingStructuredResponse.data);
        deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _ans } as ModelMessage]);
      } catch (err) {
        // Best-effort persistence of the structured-response assistant row — a
        // failure here must not lose the answer the user already saw, but it
        // MUST be surfaced (No-Silent-Catch) so a broken DB/session write does
        // not rot silently. TUI "flashed then vanished" debug trail lives here.
        console.warn(
          `[tool-engine] appendCompletedTurn(structured-response) failed: ${(err as Error)?.message ?? err}`,
        );
      }
    }
    if (stream._responseToolEmitCount > 1 && deps.session) {
      try {
        logInteraction(deps.session.id, "f6_synthesis", {
          eventSubtype: "response_tool_deduped",
          data: { emitted: stream._responseToolEmitCount, keptChars: attempt._pendingStructuredResponseLen },
        });
      } catch (err) {
        // Intentional ignore: telemetry must never break the turn; logged at debug.
        logTelemetryFailure("f6_synthesis", err);
      }
    }
  }

  if (signal.aborted) {
    if (attempt._pendingStructuredResponse) {
      try {
        const _d = attempt._pendingStructuredResponse.data as { response?: unknown };
        const _ans =
          typeof _d.response === "string" ? _d.response : JSON.stringify(attempt._pendingStructuredResponse.data);
        deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _ans } as ModelMessage]);
      } catch (err) {
        // Same best-effort persist on abort — surface the failure rather than
        // swallow it (No-Silent-Catch), mirroring the non-abort path above.
        console.warn(
          `[tool-engine] appendCompletedTurn(structured-response, aborted) failed: ${(err as Error)?.message ?? err}`,
        );
      }
    }
    deps.discardAbortedTurn(userModelMessage);
    yield { type: "done" };
    return { kind: "end" };
  }
  return { kind: "next" };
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
  const {
    deps,
    signal,
    userModelMessage,
    userMessage,
    result,
    turnModelId,
    _topMessagesForCall,
    systemForModel,
    providerOpts,
    explicitLimitNotice,
    _toolsAreEmpty,
    MAX_TEXT_TOOL_RESTEER,
    _stepLimits,
    outputLimitContinuationCap,
    isChitchat,
    taskContext,
    turnMaxOutputTokensParam,
    _ceilingHit,
  } = cx;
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

      // Summary-phase grounding check (Agent Operating Contract, runtime
      // half). Soft-flag counts / file:line refs in the final synthesis
      // that don't appear in this turn's tool outputs — possible
      // hallucination. Never blocks: emits a grounding-flag event + a
      // warn toast + an inline advisory footnote. Only runs when the
      // turn actually produced tool output (a corpus to ground against)
      // and is not chitchat. See grounding-check.ts.
      if (
        process.env.MUONROI_DISABLE_GROUNDING_CHECK !== "1" &&
        !isChitchat &&
        stream._outputLimitAction !== "continue" &&
        attempt.assistantText.trim().length > 0
      ) {
        try {
          const _gParts: string[] = [];
          let _gHadTool = false;
          for (const _gm of scrubbed as Array<{ role?: string; content?: unknown }>) {
            if (!_gm || _gm.role === "assistant") continue;
            if (_gm.role === "tool") _gHadTool = true;
            const _gc = _gm.content;
            _gParts.push(typeof _gc === "string" ? _gc : JSON.stringify(_gc));
          }
          if (_gHadTool) {
            const _claims = findUnverifiedClaims(attempt.assistantText, _gParts.join("\n"));
            if (_claims.length > 0) {
              const _footnote = buildGroundingFootnote(_claims);
              attempt.assistantText += _footnote;
              yield { type: "content", content: _footnote };
              const _gar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
                | { emitEvent: (e: unknown) => void }
                | undefined;
              const _claimTexts = _claims.map((c) => c.text);
              _gar?.emitEvent({
                t: "event",
                kind: "grounding-flag",
                claims: _claimTexts,
                count: _claims.length,
                ts: Date.now(),
              });
              _gar?.emitEvent({
                t: "event",
                kind: "toast",
                level: "warn",
                text: `grounding: ${_claims.length} unverified claim(s) — ${_claimTexts.join(", ")}`,
              });
              if (deps.session) {
                try {
                  logInteraction(deps.session.id, "grounding_flag", {
                    data: { claims: _claimTexts, count: _claims.length },
                  });
                } catch (err) {
                  // Intentional ignore: telemetry must never break the turn; logged at debug.
                  logTelemetryFailure("grounding_flag", err);
                }
              }
            }
          }
        } catch {
          /* grounding check is best-effort — never break finalize */
        }
      }

      // Host checks on the final answer (never rewrite it; footers are
      // appended, shown, persisted and logged):
      //  - test/build claims vs the session's RECORDED runs (bash,
      //    verification_run, run_gate, worker [host-verification] records);
      //  - orchestrator "the task is done" vs the pinned root goal's
      //    open_items, the latest todo list and FLOW implementation
      //    verification — without requiring a context_load call.
      const _hostFooters: string[] = [];
      if (
        process.env.MUONROI_DISABLE_GROUNDING_CHECK !== "1" &&
        !isChitchat &&
        stream._outputLimitAction !== "continue" &&
        attempt.assistantText.trim().length > 0
      ) {
        try {
          const _history = [...(deps.messages as unknown[]), ...(scrubbed as unknown[])];
          const _recorded = recordVerifications(deps.session?.id ?? "_anon", outcomesFromMessages(_history));
          const _vClaims = checkVerificationClaims(attempt.assistantText, _recorded);
          // The repository is read only when the answer actually claims completion.
          const _deliverables =
            deps.executionRole === "orchestrator" && findCompletionClaim(attempt.assistantText)
              ? await taskContext.deliverableRefusals?.()
              : undefined;
          const _completion =
            deps.executionRole === "orchestrator"
              ? checkCompletionClaim(
                  attempt.assistantText,
                  taskContext.working.snapshot(),
                  taskContext.completionFacts?.() ?? null,
                  latestOpenTodos(_history),
                  _deliverables ?? [],
                )
              : null;
          const _har = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          if (_vClaims.length > 0) {
            const _footer = buildVerificationFootnote(_vClaims);
            _hostFooters.push(_footer);
            attempt.assistantText += _footer;
            yield { type: "content", content: _footer };
            const _texts = _vClaims.map((c) => `"${c.text}" (${c.reason})`);
            _har?.emitEvent({
              t: "event",
              kind: "grounding-flag",
              claims: _texts,
              count: _texts.length,
              ts: Date.now(),
            });
            _har?.emitEvent({
              t: "event",
              kind: "toast",
              level: "warn",
              text: `grounding: ${_texts.length} test/build claim(s) without a recorded run — ${_texts.join("; ")}`,
            });
            if (deps.session)
              logInteraction(deps.session.id, "verification_claim_flag", {
                data: { claims: _vClaims, recordedRuns: _recorded.length },
              });
          }
          if (_completion) {
            const _footer = buildCompletionFooter(_completion);
            _hostFooters.push(_footer);
            attempt.assistantText += _footer;
            yield { type: "content", content: _footer };
            _har?.emitEvent({
              t: "event",
              kind: "toast",
              level: "warn",
              text: `completion: answer says done but ${_completion.openItems.length + _completion.openTodos.length + _completion.deliverables.length} item(s) remain open${_completion.implementationVerification ? ` and FLOW verification is ${_completion.implementationVerification}` : ""}`,
            });
            if (deps.session)
              logInteraction(deps.session.id, "completion_check", {
                data: {
                  status: "incomplete",
                  claim: _completion.claim,
                  rootGoal: _completion.rootGoal,
                  openItems: _completion.openItems,
                  openTodos: _completion.openTodos,
                  implementationVerification: _completion.implementationVerification,
                },
              });
          }
        } catch (err) {
          logger.warn("orchestrator", "Final-answer host checks failed; answer delivered unchecked", {
            error: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
          });
        }
      }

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
/**
 * The attempt's epilogue once the turn is persisted: pattern-loop and empty-final re-entry,
 * the JSON structured-response fallback, route feedback and the agent_response log, the
 * stop notices, output-limit and text-tool re-steer re-entry, the Stop hook, the debug
 * trace and `done`. Always ends the attempt: `restart` re-enters it, `end` ends the turn.
 */
export async function* runAttemptEpilogue(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: FinalizeContext,
): AsyncGenerator<StreamChunk, DrainOutcome, unknown> {
  const {
    deps,
    signal,
    userModelMessage,
    userMessage,
    pilCtx,
    turnModelId,
    stall,
    MAX_TEXT_TOOL_RESTEER,
    _stepLimits,
    outputLimitContinuationCap,
    turnMaxOutputTokensParam,
    _hasResponseTools,
    taskHash,
    turnStartMs,
    routerStore,
    _debugOn,
    _debugTurnId,
    _debugSteps,
    _pilEnrichmentDeltaSnapshot,
    provider,
    system,
  } = cx;
  if (signal.aborted) {
    deps.discardAbortedTurn(userModelMessage);
    yield { type: "done" };
    return { kind: "end" };
  }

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
    } catch {
      /* best-effort */
    }
    stall.dispose();
    await attempt.closeMcp?.().catch(() => {});
    return { kind: "restart" };
  }

  // Phase 5 Fix 5 — the Phase 4 4B forced-finalize-on-ceiling-hit
  // block lived here. With the matrix ceiling no longer halting the
  // stream (it's pure telemetry now), _ceilingHit can never be true
  // and this branch is dead. F6 synthesis above already covers the
  // "stream ended with no final text" case for both natural model
  // termination AND maxToolRounds halt. Keeping the comment as a
  // breadcrumb for future archaeology.

  if (!attempt.streamOk && attempt.assistantText.trim()) {
    deps.appendCompletedTurn(userModelMessage, [
      { role: "assistant", content: stripDsmlMarkup(attempt.assistantText) },
    ]);
  }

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

  // Fallback: model responded in text despite tool_choice=required
  // Attempt JSON extraction from assistant text → yield as structured_response
  if (_hasResponseTools && !stream.responseToolCalled && pilCtx.taskType && attempt.assistantText.trim()) {
    try {
      const jsonMatch = attempt.assistantText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
        if (Object.keys(parsed).length > 0) {
          stream.responseToolCalled = true;
          yield {
            type: "structured_response" as StreamChunk["type"],
            structuredResponse: {
              taskType: pilCtx.taskType,
              data: parsed,
            },
          };
        }
      }
    } catch {
      // JSON parse failed — leave as text-fallback
    }
  }

  // Track PIL output mode for /optimize metrics
  {
    const { setLastOutputMode } = await import("../pil/store.js");
    if (!_hasResponseTools) setLastOutputMode("conversational");
    else if (stream.responseToolCalled) setLastOutputMode("structured");
    else setLastOutputMode("text-fallback");
  }

  // ROUTE-11: Fire routeFeedback after turn completes (success path).
  // Must come AFTER posttool calls (posttool fires during tool-result processing above).
  // Fire-and-forget — no await. Skipped when taskHash is null (bridge absent).
  {
    const turnDuration = Date.now() - turnStartMs;
    if (taskHash) {
      // The tier actually served. Every decision now carries a taskHash, so this
      // path fires too, and the PIL task tier it used to send overwrote the served
      // tier EE had just recorded (live: balanced → fast on the same hash).
      const tier = routerStore.getState().eeTier ?? taskTypeToTier(pilCtx.taskType);
      void routeFeedback(
        taskHash,
        tier,
        turn.runtime.modelId,
        attempt.finalAnswerFailed ? "fail" : "success",
        0, // retryCount: 0 for first attempt
        turnDuration,
      );
    }
    // HTTP path: also report via router store taskHash (covers warm/cold EE routes)
    const storeHash = routerStore.getState().taskHash;
    if (storeHash) {
      reportRouteOutcome(storeHash, attempt.finalAnswerFailed ? "fail" : "success", turnDuration);
    }
  }

  // Detect a tool call emitted as plain TEXT (wrong dialect) in the final
  // assistant answer — the action never ran, so the turn would otherwise
  // end silently with broken/half-done work (live: deepseek session
  // 905d564dbde4 emitted `<read_file>` as text after a destructive edit).
  // Detect regardless of how many real tool calls already succeeded: the
  // common failure is the model doing a few real tools, then emitting the
  // NEXT call as text and stopping (live deepseek-native, full-fix CLI: 2
  // real read_file calls, then `<read_file><path>` as text → silent stop).
  // An earlier `activeToolCalls.length === 0` guard suppressed exactly
  // that case. Detector precision (structural invocation shape, not a bare
  // mention) guards against false-firing on a normal final answer.
  const _textToolCall = detectTextEmittedToolCall(attempt.assistantText);

  // Interaction log: agent response complete
  try {
    if (deps.session) {
      const sb = statusBarStore.getState();
      const turnDurationMs = Date.now() - turnStartMs;
      // BUG-A telemetry — detect raw DeepSeek native tool-call markup
      // leaking into assistant text. Signature is `<｜｜DSML｜｜` (the
      // fullwidth vertical bars are NOT pipes, they're U+FF5C).
      const _dsmlSig = "｜｜DSML｜｜";
      const _dsmlMatches = attempt.assistantText.includes(_dsmlSig);
      const _codeBlockBash = /```\s*bash\b/i.test(attempt.assistantText);
      logInteraction(deps.session.id, "agent_response", {
        model: turnModelId,
        inputTokens: sb.in_tokens,
        outputTokens: sb.out_tokens,
        durationMs: turnDurationMs,
        data: {
          textLength: attempt.assistantText.length,
          toolCallCount: attempt.activeToolCalls.length,
          compacted: deps.getCompactedThisTurn(),
          dsmlLeak: _dsmlMatches,
          bashCodeBlock: _codeBlockBash,
          textToolXmlLeak: _textToolCall.detected,
          textToolXmlTool: _textToolCall.tool,
          incomplete: attempt.finalAnswerFailed,
        },
      });
    }
  } catch {
    /* fail-open */
  }

  // `/ideal` only: the turn has no step limit and was ended because it
  // stopped making progress. Say so — a silent stop reads like a crash.
  if (stream._noProgressHit) {
    yield {
      type: "content",
      content:
        `\n\n[Stopped: the last steps only repeated tool calls that had already run with identical results — ` +
        `no progress. This turn has no step limit; it ends when it stops moving.]\n`,
    };
  }

  // F3b — surface hard-cap stop (absolute ceiling, cannot be bumped).
  if (stream._hardCapHit) {
    yield {
      type: "content",
      content:
        `\n\n[Hard limit reached: Agent hit the absolute step ceiling of ${deps.hardMaxToolRounds} steps. ` +
        `This turn cannot continue — too many LLM round-trips. ` +
        `Start a new turn or break your task into smaller steps.]\n`,
    };
  }

  // Surface the round-cap stop so the user knows why the agent halted
  // (session 7dcf8fd7d6a4 hit stepCountIs(100) silently, looked like a
  // crash). AI SDK reports finishReason='tool-calls' when the step cap
  // fires with tool calls still pending — distinct from 'stop' (model
  // chose to end). We only warn when stepNumber ≥ cap so a model that
  // legitimately terminates mid-tool-call (rare) doesn't get a false
  // warning. No cap exists inside `/ideal`, so no such warning there.
  if (
    stream._lastFinishReason === "tool-calls" &&
    deps.explicitStepLimit === undefined &&
    Number.isFinite(_stepLimits.softCap) &&
    attempt.stepNumber >= deps.maxToolRounds - 1
  ) {
    yield {
      type: "content",
      content:
        `\n\n[Stopped: Agent paused execution to prevent runaway loops (hit step cap of ${deps.maxToolRounds}). ` +
        `If you want to continue the current task, simply reply with "continue" or "tiếp tục". ` +
        `For long tasks, we strongly recommend running the \`/compact\` command first to free up context memory before continuing.]\n`,
    };
  }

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
    } catch {
      /* best-effort */
    }
    await attempt.closeMcp?.().catch(() => {});
    return { kind: "restart" };
  }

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
    await attempt.closeMcp?.().catch(() => {});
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
      await attempt.closeMcp?.().catch(() => {});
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

  const stopInput: StopHookInput = {
    hook_event_name: "Stop",
    session_id: deps.session?.id,
    cwd: deps.bash.getCwd(),
  };
  await deps.fireHook(stopInput, signal).catch(hookFailed("Stop", deps.session?.id));

  // Debug trace: emit pipeline summary
  if (_debugOn) {
    const sb = statusBarStore.getState();
    const defaultInfo = getModelInfo(deps.modelId);
    const usedInfo = getModelInfo(turnModelId);
    const routerSaved =
      defaultInfo && usedInfo && defaultInfo.outputPrice > usedInfo.outputPrice
        ? (sb.out_tokens * (defaultInfo.outputPrice - usedInfo.outputPrice)) / 1_000_000
        : 0;
    const cacheSaved =
      sb.cache_read_tokens > 0 && defaultInfo
        ? (sb.cache_read_tokens *
            (defaultInfo.inputPrice - (defaultInfo.cachedInputPrice ?? defaultInfo.inputPrice * 0.1))) /
          1_000_000
        : 0;
    const trace: TurnTrace = {
      turn_id: _debugTurnId,
      timestamp: turnStartMs,
      raw_prompt: userMessage,
      steps: _debugSteps,
      model_requested: deps.modelId,
      model_used: turnModelId,
      routed: turnModelId !== deps.modelId,
      input_tokens: sb.in_tokens,
      output_tokens: sb.out_tokens,
      cache_read_tokens: sb.cache_read_tokens,
      cost_usd: sb.session_usd,
      estimated_savings: {
        pil_tokens_saved: _pilEnrichmentDeltaSnapshot > 0 ? _pilEnrichmentDeltaSnapshot : 0,
        cache_tokens_saved: sb.cache_read_tokens,
        router_cost_saved_usd: routerSaved,
        total_tokens_saved: (_pilEnrichmentDeltaSnapshot > 0 ? _pilEnrichmentDeltaSnapshot : 0) + sb.cache_read_tokens,
        total_cost_saved_usd: routerSaved + cacheSaved,
      },
    };
    recordTurnTrace(trace);

    const traceLines: string[] = [];
    traceLines.push("\n┌─ Pipeline Trace ─────────────────────────");
    for (const step of _debugSteps) {
      const dur = step.duration_ms < 1 ? "<1ms" : `${step.duration_ms}ms`;
      const saved = step.tokens_saved ? ` (saved ~${step.tokens_saved} tok)` : "";
      traceLines.push(`│ ▸ ${step.name} [${dur}]${saved}`);
      traceLines.push(`│   ${step.output_summary}`);
    }
    const routeLabel = trace.routed ? `${trace.model_requested}→${trace.model_used}` : trace.model_used;
    traceLines.push(
      `│ Model: ${routeLabel} | ↑${sb.in_tokens} ↓${sb.out_tokens} | ${sb.spend_unknown ? "unknown" : `$${sb.session_usd.toFixed(4)}`}`,
    );
    if (trace.estimated_savings.total_cost_saved_usd > 0) {
      traceLines.push(
        `│ Savings: ~${trace.estimated_savings.total_tokens_saved} tok, ~$${trace.estimated_savings.total_cost_saved_usd.toFixed(4)}`,
      );
    }
    traceLines.push("└──────────────────────────────────────────\n");
    yield { type: "content", content: traceLines.join("\n") };
  }

  // Yield done FIRST so the UI releases isProcessing immediately.
  // postTurnCompact is a background optimization that must not block
  // the composer — without this, DeepSeek's 5-30s compaction call
  // keeps the input in loading state and queued messages hang.
  //
  // CRITICAL: postTurnCompact MUST be fire-and-forget (void, NOT await).
  // Even though yield-done happens first, the for-await loop in
  // use-app-logic.tsx does NOT exit until the generator returns.
  // An awaited postTurnCompact blocks the generator's return, which
  // blocks the for-await loop, which blocks finalizeActiveTurn.
  if (turn.modelInfo?.contextWindow) {
    void deps
      .postTurnCompact(provider, system, turn.modelInfo.contextWindow, signal)
      .catch(postTurnCompactFailed(deps.session?.id));
  }
  // Reactive delegation: report this turn's observed tool-output load so
  // the next turn can escalate to an isolated sub-session when it proves
  // heavy — independent of the fragile upfront router. See reactive-delegation.ts.
  deps.reportTurnToolLoad?.(turn._topLevelCapState?.cumulative ?? 0);
  yield { type: "done" };
  return { kind: "end" };
}
