// Stream-part handlers of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): one async generator
// per fullStream part kind. Each yields the chunks the inline `case` yielded and
// returns a PartOutcome; the for-await loop in tool-engine.ts acts on it, so
// `continue streamAttempt` / `return` stay lexically inside that loop and the
// stream iterator is still closed by the loop itself. Case bodies moved verbatim:
// `break` -> `return { kind: "next" }`, `return` -> `return { kind: "end" }`,
// `continue streamAttempt` -> `return { kind: "restart" }`.
// Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage, streamText, TextStreamPart, ToolSet } from "ai";
import type { PreToolUseHookInput } from "../hooks/types";
import { getResponseTaskType, isResponseTool } from "../pil/index.js";
import { getNextMessageSequence, logInteraction, persistToolCallWriteAhead } from "../storage/index.js";
import type { StreamChunk, ToolCall } from "../types/index";
import { stableCallId } from "./pending-calls.js";
import { containsEncryptedReasoning } from "./reasoning";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type {
  assembleRequestMessages,
  assembleRequestSystem,
  buildRequestProviderOptions,
} from "./tool-engine-request.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { logTelemetryFailure, RESPONSE_TOOL_SPAM_CAP } from "./tool-engine-support.js";
import type { armProviderWatchdog } from "./tool-engine-watchdog.js";
import { notifyObserver, toToolCall } from "./tool-utils";

/** What the stream loop does after a part: keep draining, restart the attempt, or end the turn. */
export type PartOutcome = { kind: "next" } | { kind: "restart" } | { kind: "end" };

/** One fullStream part of the given kind. */
export type StreamPart<K extends TextStreamPart<ToolSet>["type"]> = Extract<TextStreamPart<ToolSet>, { type: K }>;

/** Attempt-scoped values the part handlers read (created once per streamText call). */
export interface StreamPartContext {
  deps: MessageProcessorDeps;
  signal: ToolEngineArgs["signal"];
  observer: ToolEngineArgs["observer"];
  stall: ReturnType<typeof armProviderWatchdog>["stall"];
  tools: ToolSet;
  _topCallId: string;
  userModelMessage: ToolEngineArgs["userModelMessage"];
  userMessage: ToolEngineArgs["userMessage"];
  pilCtx: ToolEngineArgs["pilCtx"];
  turnModelId: ToolEngineArgs["turnModelId"];
  result: ReturnType<typeof streamText<ToolSet>>;
  MAX_STREAM_RETRIES: ToolEngineArgs["MAX_STREAM_RETRIES"];
  maxStallRetries: number;
  planStallReprompt: () => number | null;
  _topMessagesForCall: ReturnType<typeof assembleRequestMessages>["_topMessagesForCall"];
  systemForModel: ReturnType<typeof assembleRequestSystem>["systemForModel"];
  providerOpts: ReturnType<typeof buildRequestProviderOptions>["providerOpts"];
  userWriteAheadSeq: ToolEngineArgs["userWriteAheadSeq"];
}

/** Stream part "text-delta": real text: streams it and emits llm-token telemetry. */
export async function* handleTextDelta(
  part: StreamPart<"text-delta">,
  _turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { stall, _topCallId } = cx;
  stall.petProgress(); // real forward progress — reset the no-progress guard
  attempt.assistantText += part.text;
  // Task 2.6b — emit llm-token (agent-mode only; high-volume, default-off per Phase 4).
  try {
    const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    _ar?.emitEvent({
      t: "event",
      kind: "llm-token",
      correlationId: _topCallId,
      delta: part.text,
      tokenIndex: stream._topTokenIndex++,
    });
  } catch {
    /* best-effort */
  }
  yield { type: "content", content: part.text };
  return { kind: "next" };
}

/** Stream part "reasoning-delta": reasoning: hides encrypted reasoning, records the rest for intent context. */
export async function* handleReasoningDelta(
  part: StreamPart<"reasoning-delta">,
  _turn: TurnState,
  attempt: AttemptState,
  _stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { deps } = cx;
  attempt.reasoningPreview = `${attempt.reasoningPreview}${part.text}`.slice(-256);
  if (containsEncryptedReasoning(attempt.reasoningPreview)) {
    if (!attempt.encryptedReasoningHidden) {
      attempt.encryptedReasoningHidden = true;
      yield { type: "reasoning", content: "[Encrypted reasoning hidden]" };
    }
    return { kind: "next" };
  }
  // P0 native observation: accumulate reasoning for intent context.
  deps.appendTurnAssistantReasoning(part.text);
  yield { type: "reasoning", content: part.text };
  return { kind: "next" };
}

/** Stream part "tool-call": a tool call: response-tool buffering and spam cap, PreToolUse hook, write-ahead. */
export async function* handleToolCall(
  part: StreamPart<"tool-call">,
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { deps, signal, observer, stall, tools, userModelMessage, userMessage, pilCtx } = cx;
  stall.petProgress(); // real forward progress — reset the no-progress guard
  const tc = toToolCall(part);
  attempt.activeToolCalls.push(tc);
  // SAMR: track that Phase 1 produced tool calls → transition to Phase 2
  if (turn.stepRouterPhase === "phase1") attempt.phase1HadToolCalls = true;

  // Response tool = the terminal final answer (identity execute;
  // the payload lives in the call args). Buffer it (longest-wins)
  // straight from the args and gate UI/DB/exec spam: cheap models
  // sometimes emit the response tool MANY times in ONE generation
  // (session 8d8f498268ed: 80× identical respond_general hedge in
  // one step). stopWhen only halts BETWEEN steps, so it can't stop
  // an in-step spam — this does. Surface only the first indicator;
  // if the model spams past the cap, finalize NOW with the
  // buffered answer instead of streaming out the degenerate step.
  if (tools[tc.function.name] && isResponseTool(tc.function.name)) {
    stream._responseToolEmitCount += 1;
    try {
      const _payload = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      const _len = JSON.stringify(_payload).length;
      if (_len > attempt._pendingStructuredResponseLen) {
        attempt._pendingStructuredResponseLen = _len;
        attempt._pendingStructuredResponse = {
          taskType: getResponseTaskType(tc.function.name) ?? tc.function.name,
          data: _payload,
        };
      }
    } catch {
      /* keep the prior buffered payload */
    }
    stream.responseToolCalled = true;
    // Only the first response-tool call gets a UI indicator.
    if (stream._responseToolEmitCount === 1) {
      yield { type: "tool_calls", toolCalls: [tc] };
    }
    if (stream._responseToolEmitCount >= RESPONSE_TOOL_SPAM_CAP && attempt._pendingStructuredResponse) {
      if (deps.session) {
        try {
          logInteraction(deps.session.id, "f6_synthesis", {
            eventSubtype: "response_tool_spam_abort",
            data: {
              emitted: stream._responseToolEmitCount,
              keptChars: attempt._pendingStructuredResponseLen,
            },
          });
        } catch (err) {
          // Intentional ignore: telemetry must never break the turn; logged at debug.
          logTelemetryFailure("f6_synthesis", err);
        }
      }
      // Persist a clean turn (user + the single buffered answer)
      // so history stays usable; the spam is dropped. Mirrors the
      // tool-repetition abort: yield + done + return (do NOT await
      // result.response — the stream is still spewing calls).
      const _data = attempt._pendingStructuredResponse.data as { response?: unknown };
      const _answerText =
        typeof _data.response === "string" ? _data.response : JSON.stringify(attempt._pendingStructuredResponse.data);
      try {
        deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _answerText } as ModelMessage]);
      } catch (persistErr) {
        console.error(`[message-processor] response-tool-spam persist failed: ${(persistErr as Error)?.message}`);
      }
      yield {
        type: "structured_response" as StreamChunk["type"],
        structuredResponse: attempt._pendingStructuredResponse,
      };
      yield { type: "done" };
      return { kind: "end" };
    }
    return { kind: "next" }; // response tools skip write-ahead/hooks/normal tool_calls yield
  }

  // EE PreToolUse hook: fire intercept before tool execution.
  {
    const turnAssistantReasoning = deps.getTurnAssistantReasoning();
    const intentContext: import("../hooks/types.js").PreToolIntentContext = {
      ...(turnAssistantReasoning ? { assistantReasoningExcerpt: turnAssistantReasoning.slice(-200) } : {}),
      ...(deps.priorWarningIdsInSession?.size > 0
        ? {
            priorWarningIdsInSession: Array.from(deps.priorWarningIdsInSession as Set<string>).slice(-20),
          }
        : {}),
      ...(pilCtx.flowPhase ? { flowPhase: pilCtx.flowPhase } : {}),
      ...(userMessage.slice(0, 200) ? { userGoalExcerpt: userMessage.slice(0, 200) } : {}),
    };
    const preInput: PreToolUseHookInput = {
      hook_event_name: "PreToolUse",
      tool_name: tc.function.name,
      tool_input: JSON.parse(tc.function.arguments || "{}"),
      session_id: deps.session?.id,
      cwd: deps.bash.getCwd(),
      ...(Object.keys(intentContext).length > 0 ? { intent_context: intentContext } : {}),
    };
    const preResult = await deps.fireHook(preInput, signal).catch(() => ({
      blocked: false,
      blockingErrors: [] as Array<{ command: string; stderr: string }>,
      preventContinuation: false,
      additionalContexts: [] as string[],
      results: [] as import("../hooks/types.js").HookResult[],
      eeMatches: [] as import("../hooks/types.js").EEMatchEntry[],
    }));
    for (const ctx of preResult.additionalContexts ?? []) {
      yield { type: "content", content: `${ctx}\n` };
    }
    // Store structured EE matches for session guidance injection on next turn.
    for (const m of preResult.eeMatches ?? []) {
      deps.sessionEEGuidance.set(m.id, {
        toolName: m.toolName,
        message: m.message,
        why: m.why,
        confidence: m.confidence,
      });
      // Cap at 30 entries — oldest first, trim when exceeded.
      if (deps.sessionEEGuidance.size > 30) {
        const firstKey = deps.sessionEEGuidance.keys().next().value;
        if (firstKey !== undefined) deps.sessionEEGuidance.delete(firstKey);
      }
    }
    // P0 native observation: track which principle IDs surfaced
    // this turn so the next intercept can dedup server-side.
    try {
      const { getLastSurfacedState } = await import("../ee/intercept.js");
      const { surfacedIds } = getLastSurfacedState();
      for (const id of surfacedIds) deps.priorWarningIdsInSession.add(id);
      // Cap memory: keep only most-recent 100 IDs.
      if (deps.priorWarningIdsInSession.size > 100) {
        const arr = Array.from(deps.priorWarningIdsInSession);
        deps.setPriorWarningIdsInSession(new Set(arr.slice(-100)));
      }
    } catch {
      /* fail-open */
    }
  }

  // Pitfall 9: log the pending call so reconcile() can recover any
  // staged .tmp files if the process is killed before tool-result.
  if (deps.pendingCalls) {
    const turnId = deps.session?.id ?? "anon";
    const callId = stableCallId(turnId, tc.function.name, tc.function.arguments);
    // Phase 0: predictStagedPaths = [] for all tools (refined in Phase 1).
    void deps.pendingCalls.begin({ call_id: callId, tool_name: tc.function.name }).catch(() => {});
    // Attach callId to the ToolCall so tool-result can end it.
    (tc as ToolCall & { _pendingCallId?: string })._pendingCallId = callId;
  }

  // Phase A4: write-ahead persistence — insert a pending row into
  // tool_calls BEFORE executing the tool. If the stream throws
  // mid-call (e.g. provider 5xx, abort, network drop), this row
  // remains as `pending` so `usage forensics` can show the args
  // the model passed. The post-stream appendMessages() path
  // (INSERT OR IGNORE + UPDATE) will finalize this row to
  // `completed` once the turn settles normally.
  if (deps.sessionStore && deps.session) {
    // Predicted assistant seq: user message + assistant message
    // are appended atomically by appendCompletedTurn().
    // getNextMessageSequence() returns the seq the user message
    // will get; the assistant message is the next one after.
    let predictedSeq = -1;
    try {
      predictedSeq = getNextMessageSequence(deps.session.id) + 1;
    } catch {
      /* fail-open — leave predictedSeq=-1; post-stream UPDATE corrects it */
    }
    persistToolCallWriteAhead(deps.session.id, predictedSeq, tc.id, tc.function.name, tc.function.arguments || "{}");
  }
  notifyObserver(observer?.onToolStart, {
    toolCall: tc,
    timestamp: Date.now(),
  });
  // Interaction log: tool call start
  try {
    if (deps.session) {
      logInteraction(deps.session.id, "tool_call", {
        eventSubtype: tc.function.name,
        data: {
          toolCallId: tc.id,
          argsPreview: tc.function.arguments.slice(0, 200),
        },
      });
    }
  } catch {
    /* fail-open */
  }
  yield { type: "tool_calls", toolCalls: [tc] };
  return { kind: "next" };
}
