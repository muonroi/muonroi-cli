// One job: close an attempt once its turn is persisted — report it (route outcome, PIL output
// mode, agent_response, stop notices, Stop hook, debug trace) and yield `done` — re-running the
// attempt instead when a re-entry condition holds.
//
// Split out of tool-engine-finalize.ts (docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md);
// the body moved verbatim. runStreamAttempt (tool-engine-attempt.ts) runs it after finalizeResponse.
// Must not import tool-engine.ts or message-processor.ts.

import { routeFeedback } from "../ee/bridge.js";
import type { StopHookInput } from "../hooks/types";
import { getModelInfo } from "../models/registry.js";
import { taskTypeToTier } from "../pil/task-tier-map.js";
import { reportRouteOutcome } from "../router/decide.js";
import { statusBarStore } from "../state/status-bar-store.js";
import { recordTurnTrace, type TurnTrace } from "../state/turn-trace.js";
import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { stripDsmlMarkup } from "./dsml-markup.js";
import { detectTextEmittedToolCall } from "./text-tool-call-detector.js";
import type { DrainOutcome, FinalizeContext } from "./tool-engine-finalize.js";
import {
  reenterForEmptyFinal,
  reenterForOutputLimit,
  reenterForTextToolCall,
  reenterOnPatternLoop,
} from "./tool-engine-reentry.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { hookFailed, logTelemetryFailure, postTurnCompactFailed } from "./tool-engine-support.js";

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
    _stepLimits,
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

  if ((await reenterOnPatternLoop(turn, attempt, cx)).kind === "restart") return { kind: "restart" };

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

  if ((await reenterForEmptyFinal(turn, attempt, cx)).kind === "restart") return { kind: "restart" };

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
    } catch (err) {
      // JSON parse failed — leave as text-fallback (expected for prose; debug only).
      logger.debug("orchestrator", "structured fallback: answer JSON did not parse; kept as text", {
        error: err instanceof Error ? err.message : String(err),
      });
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
  } catch (err) {
    // Fail-open: telemetry must never break the turn.
    logTelemetryFailure("agent_response", err);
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

  if ((await reenterForOutputLimit(turn, attempt, stream, cx)).kind === "restart") return { kind: "restart" };

  if ((yield* reenterForTextToolCall(turn, attempt, _textToolCall, cx)).kind === "restart") return { kind: "restart" };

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
