// Post-drain phases of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): what runs after the
// fullStream drained, up to persisting the turn. Each phase returns a DrainOutcome;
// tool-engine.ts turns `restart` into the attempt loop's `continue` and `end` into
// `return`. Bodies moved verbatim: `continue` -> `return { kind: "restart" }`,
// `return` -> `return { kind: "end" }`.
// Must not import tool-engine.ts or message-processor.ts.

import type { ModelMessage } from "ai";
import { normalizeStructuredResponseTaskType } from "../pil/index.js";
import { scrubImagePayloadsInMessages } from "../providers/mcp-vision-bridge.js";
import { InputCeilingExceededError } from "../providers/model-gate";
import type { resolveMaxOutputTokensParam } from "../providers/runtime.js";
import { ToolCallMarkupLeakError } from "../providers/tool-markup-guard.js";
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
import { isContextLimitError } from "./error-utils";
import { buildGroundingFootnote, findUnverifiedClaims } from "./grounding-check.js";
import {
  appendNoticeToFinalMessages,
  buildOutputLimitNotice,
  decideOutputLimitAction,
} from "./output-limit-continuation.js";
import { sanitizeModelMessages } from "./reasoning";
import { forcedFinalize } from "./scope-ceiling.js";
import { detectReplyLanguageHint } from "./stall-rescue.js";
import type { TaskContext } from "./task-context.js";
import { describeLeakedToolCalls } from "./text-tool-call-detector.js";
import { runConveneCouncil, spliceConveneToolResult } from "./tool-engine-council.js";
import type { ToolEngineArgs } from "./tool-engine-deps.js";
import { rewriteSafetyApprovedToolResults } from "./tool-engine-history.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import type { StreamPartContext } from "./tool-engine-stream-parts.js";
import { hasPendingPlanReview, logTelemetryFailure } from "./tool-engine-support.js";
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
