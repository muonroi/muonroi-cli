// Stream-part handlers of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): one async generator
// per fullStream part kind. Each yields the chunks the inline `case` yielded and
// returns a PartOutcome; the for-await loop in tool-engine-attempt.ts acts on it
// (restart / end leave that loop with a `return`, so the loop itself still closes
// the stream iterator). Case bodies moved verbatim:
// `break` -> `return { kind: "next" }`, `return` -> `return { kind: "end" }`,
// `continue streamAttempt` -> `return { kind: "restart" }`.
// Must not import tool-engine.ts or message-processor.ts.

import type { ModelMessage, streamText, TextStreamPart, ToolSet } from "ai";
import type { PostToolUseFailureHookInput, PostToolUseHookInput, PreToolUseHookInput } from "../hooks/types";
import { getResponseTaskType, isResponseTool } from "../pil/index.js";
import { bridgeMcpToolResult } from "../providers/mcp-vision-bridge.js";
import {
  getNextMessageSequence,
  logInteraction,
  markToolCallErrored,
  persistToolCallWriteAhead,
  persistToolResultWriteAhead,
} from "../storage/index.js";
import { snapshotFromTodoWriteArgs } from "../tools/todo-write-snapshot.js";
import type { StreamChunk, ToolCall } from "../types/index";
import { logger } from "../utils/logger.js";
import { stableCallId } from "./pending-calls.js";
import { containsEncryptedReasoning } from "./reasoning";
import type { SafetyOverrideVerdict } from "./safety-askcard.js";
import { parseSafetyBlock, shouldAutoAllowYolo } from "./safety-intercept.js";
import { pushStallToolResult } from "./stall-rescue.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import { handleAbortPart, handleErrorPart } from "./tool-engine-recovery.js";
import type {
  assembleRequestMessages,
  assembleRequestSystem,
  buildRequestProviderOptions,
} from "./tool-engine-request.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { hookFailed, logTelemetryFailure, RESPONSE_TOOL_SPAM_CAP } from "./tool-engine-support.js";
import type { armProviderWatchdog } from "./tool-engine-watchdog.js";
import {
  buildToolRepetitionAbortMessage,
  recordToolError as recordToolRepetitionError,
  recordToolSuccess as recordToolRepetitionSuccess,
} from "./tool-repetition-detector.js";
import { getFinishReason, getUsage, notifyObserver, toToolCall, toToolResult } from "./tool-utils";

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
/** Stream part "tool-result": a tool result: vision bridge, safety-block intercept, PostToolUse hook, write-ahead. */
export async function* handleToolResult(
  part: StreamPart<"tool-result">,
  _turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { deps, signal, observer, turnModelId } = cx;
  const tc: ToolCall = {
    id: part.toolCallId,
    type: "function",
    function: { name: part.toolName, arguments: JSON.stringify(part.input ?? {}) },
  };
  let tr = toToolResult(part.output, part.toolName);

  // Vision Bridge: proxy image-bearing tool results for text-only models (any tool, not just MCP)
  try {
    const bridgeResult = await bridgeMcpToolResult(
      part.toolName,
      tr.output,
      turnModelId,
      signal,
      part.toolCallId,
      deps.session?.id,
    );
    if (bridgeResult.proxied) {
      tr = {
        ...tr,
        output: typeof bridgeResult.output === "string" ? bridgeResult.output : JSON.stringify(bridgeResult.output),
      };
      yield { type: "content", content: `[Vision Bridge: image → text for ${turnModelId}]\n` };
    }
  } catch (err) {
    console.error("[Agent:visionBridge] failed to process image for tool result", err);
  }

  // Safety-block intercept: when bash.execute returns a
  // "BLOCKED (...):" error, surface an askcard to the user via
  // deps.askSafetyOverride. If allowed, rewrite the output as a
  // success so the model knows the command was approved (it may
  // retry on the next turn). The approved command is stored in
  // the global __muonroiSafetyApproved map so builtin-shell-tool.ts's
  // bash.execute bypasses the block on the retry.
  const _outputText = [tr.output, tr.error].filter((x): x is string => typeof x === "string").join("\n");
  const _parsedBlock = parseSafetyBlock(_outputText);
  if (_parsedBlock && part.toolName === "bash") {
    const _blockKind = _parsedBlock.kind;
    const _blockReason = _parsedBlock.reason;
    const _command =
      typeof part.input === "object" && part.input != null
        ? String((part.input as Record<string, unknown>).command ?? "")
        : "";

    // empty-bash: auto-block without askcard.
    // The BLOCKED error from builtin-shell-tool.ts already steers the agent
    // to self-correct. Showing an askcard adds user friction for
    // no benefit (empty bash calls are never intentional) and
    // wastes a turn of user interaction per strike.
    if (_blockKind === "empty-bash") {
      tr = { ...tr, success: false, error: _outputText, output: _outputText };
    } else {
      // yolo mode auto-approves lower-severity blocks (git-safety /
      // dangerous) so "don't ask me" actually stops asking — but a
      // catastrophic, irreversible command STILL shows the askcard,
      // even in yolo. Everything else surfaces the interactive
      // safety-override card via deps.askSafetyOverride (registered
      // by the TUI); when no handler is wired (headless / batch),
      // that resolves to { action: "block" }, preserving the
      // backward-compatible hard-stop for non-interactive runs.
      let _verdict: SafetyOverrideVerdict;
      if (shouldAutoAllowYolo(_blockKind, deps.permissionMode)) {
        _verdict = { action: "allow-once" };
        yield {
          type: "content",
          content: `[yolo: auto-approved blocked command: ${_blockKind}]\n`,
        };
      } else {
        _verdict = deps.askSafetyOverride
          ? await deps.askSafetyOverride({
              kind: _blockKind,
              toolName: part.toolName,
              blockedItem: _command,
              reason: _blockReason,
              source: "bash.execute",
            })
          : { action: "block" as const };
      }
      if (_verdict.action === "allow-once" || _verdict.action === "allow-session") {
        // Store approval so builtin-shell-tool.ts can bypass the block on retry.
        const _globalSafety = globalThis as typeof globalThis & {
          __muonroiSafetyApproved?: Map<string, { kind: "once" | "session"; command: string }>;
        };
        if (!_globalSafety.__muonroiSafetyApproved) {
          _globalSafety.__muonroiSafetyApproved = new Map();
        }
        _globalSafety.__muonroiSafetyApproved.set(part.toolCallId, {
          kind: _verdict.action === "allow-session" ? "session" : "once",
          command: _command,
        });
        // Rewrite tool result as success so the stream continues
        // without an error. The model will see "Approved: ..." and
        // may retry the tool call on the next turn, at which point
        // builtin-shell-tool.ts will see the approval and actually run it.
        tr = { ...tr, success: true, output: `Approved (${_verdict.action}): ${_blockReason}` };
        yield {
          type: "content",
          content: `[User approved blocked command: ${_blockKind} — ${_verdict.action}]\n`,
        };
      }
      if (_verdict.action === "block") {
        tr = { ...tr, success: false, error: _outputText, output: _outputText };
      }
    }
  }

  // Capture into the stall-rescue digest before any further
  // processing — if the stream stalls after this, these outputs
  // are all we have to synthesize a final answer from.
  pushStallToolResult(
    attempt.turnToolResults,
    part.toolName,
    typeof tr.output === "string" ? tr.output : JSON.stringify(tr.output),
  );

  // Pitfall 9: settle the pending call log entry.
  if (deps.pendingCalls) {
    const pending = attempt.activeToolCalls.find((t) => t.id === part.toolCallId);
    const callId = (pending as ToolCall & { _pendingCallId?: string })?._pendingCallId;
    if (callId) {
      const endStatus = signal.aborted ? "aborted" : "settled";
      void deps.pendingCalls.end(callId, endStatus).catch(() => {});
    }
  }
  // EE PostToolUse hook: fire-and-forget after tool execution.
  {
    const postInput: PostToolUseHookInput = {
      hook_event_name: "PostToolUse",
      tool_name: part.toolName,
      tool_input: (part.input as Record<string, unknown>) ?? {},
      tool_output:
        typeof tr.output === "string" ? { text: tr.output } : ((tr.output as unknown as Record<string, unknown>) ?? {}),
      session_id: deps.session?.id,
      cwd: deps.bash.getCwd(),
    };
    await deps.fireHook(postInput, signal).catch((err: any) => {
      console.error("[Agent:PostToolUse hook] failed", err);
    });
  }

  // Response tool: yield as structured_response instead of tool_result.
  // AI SDK v5 wraps tool outputs as `{type:"json", value:{...}}`; unwrap
  // to expose the schema-shaped payload to the UI renderer.
  if (isResponseTool(part.toolName)) {
    stream.responseToolCalled = true;
    // Payload was already buffered (longest-wins) from the
    // tool-CALL args above; re-buffer from the executed result as
    // a fallback (unwraps the AI-SDK `{type:"json",value}` shape).
    // Counting + the spam cap live in the tool-call branch.
    const taskType = getResponseTaskType(part.toolName);
    const rawOutput = part.output as unknown;
    const unwrapped =
      rawOutput && typeof rawOutput === "object" && (rawOutput as { type?: string }).type === "json"
        ? ((rawOutput as { value?: unknown }).value ?? {})
        : (rawOutput ?? {});
    const _len = JSON.stringify(unwrapped ?? {}).length;
    if (_len > attempt._pendingStructuredResponseLen) {
      attempt._pendingStructuredResponseLen = _len;
      attempt._pendingStructuredResponse = {
        taskType: taskType ?? part.toolName,
        data: unwrapped as Record<string, unknown>,
      };
    }
    notifyObserver(observer?.onToolFinish, { toolCall: tc, toolResult: tr, timestamp: Date.now() });
    return { kind: "next" };
  }

  notifyObserver(observer?.onToolFinish, {
    toolCall: tc,
    toolResult: tr,
    timestamp: Date.now(),
  });
  // Interaction log: tool result.
  // Phase 5 BUG-J — for edit/write/update tools, persist the
  // structured diff (file_path, +N/-M counts, isNew flag, and
  // a bounded patch preview) so forensics queries can audit
  // what actually changed in each turn without re-reading
  // git history. Earlier the log only had the summary string
  // ("Edited X (+1 -1)") — the patch text was lost.
  try {
    if (deps.session) {
      const outputPreview =
        typeof tr.output === "string" ? tr.output.slice(0, 200) : JSON.stringify(tr.output).slice(0, 200);
      const _trWithDiff = tr as {
        diff?: { filePath: string; additions: number; removals: number; patch: string; isNew: boolean };
      };
      const diffMeta =
        _trWithDiff.diff &&
        (tc.function.name === "edit_file" || tc.function.name === "write_file" || tc.function.name === "update_file")
          ? {
              filePath: _trWithDiff.diff.filePath,
              additions: _trWithDiff.diff.additions,
              removals: _trWithDiff.diff.removals,
              isNew: _trWithDiff.diff.isNew,
              // Cap at 4000 chars — enough to inspect small/medium
              // edits without ballooning the SQLite row. Large
              // refactors get truncated with a tail marker so
              // readers know the patch is partial.
              patchPreview:
                _trWithDiff.diff.patch.length > 4000
                  ? `${_trWithDiff.diff.patch.slice(0, 4000)}\n…[truncated]`
                  : _trWithDiff.diff.patch,
            }
          : undefined;
      logInteraction(deps.session.id, "tool_result", {
        eventSubtype: tc.function.name,
        data: {
          success: tr.success,
          outputPreview,
          ...(tr.preview ? { preview: true } : {}),
          ...(diffMeta ? { diff: diffMeta } : {}),
        },
      });
    }
  } catch (error) {
    logger.file("warn", "storage", "Tool result diagnostic write failed", {
      tool: tc.function.name,
      error,
    });
  }
  // Durably record the finished call NOW, not at turn end. If the
  // turn is aborted later (idle watchdog on a wedged tool), the
  // end-of-turn appendMessages never runs and every result already
  // produced would be lost — session 7ec700df5589 ended with 9
  // tool_calls stuck 'pending' and 0 tool_results despite 8 recorded
  // successes. appendMessages stays authoritative and overwrites this.
  if (deps.sessionStore && deps.session) {
    persistToolResultWriteAhead(deps.session.id, part.toolCallId, {
      success: tr.success,
      ...(tr.preview ? { preview: true } : {}),
      output: tr.output,
      error: tr.error,
    });
  }
  yield { type: "tool_result", toolCall: tc, toolResult: tr };
  // Reset tool-repetition counter on any non-error result. A
  // successful call between two failures of the same shape is
  // progress and should not accumulate toward the abort gate.
  if (tr.success) {
    recordToolRepetitionSuccess(deps.session?.id ?? null);
  }
  // todo_write side-effect: surface the task list to the UI via a
  // dedicated chunk so the sticky checklist panel can re-render
  // without parsing tool args itself. Skipped when the snapshot
  // doesn't parse (malformed args) so the UI is never poisoned.
  if (tr.success && (tc.function.name === "todo_write" || tc.function.name.startsWith("flow_"))) {
    try {
      // A flow_* call means the workflow plan IS the checklist. A
      // todo_write does not: preferring the CWD's `.planning/PLAN.md`
      // there replaced the model's own todos with whatever plan the
      // repo happens to carry.
      const { getTaskListSnapshotFromFlow } = require("../workflow/phase-sync.js");
      const snap = tc.function.name.startsWith("flow_") ? getTaskListSnapshotFromFlow(deps.bash.getCwd()) : null;
      if (snap) {
        yield { type: "task_list_update", taskListSnapshot: snap };
      } else if (tc.function.name === "todo_write") {
        const snapLegacy = snapshotFromTodoWriteArgs(tc.function.arguments);
        if (snapLegacy) yield { type: "task_list_update", taskListSnapshot: snapLegacy };
      }
    } catch (err) {
      logger.error("orchestrator", "task-list snapshot failed; falling back to todo_write args", {
        tool: tc.function.name,
        message: (err as Error)?.message,
      });
      if (tc.function.name === "todo_write") {
        const snapLegacy = snapshotFromTodoWriteArgs(tc.function.arguments);
        if (snapLegacy) yield { type: "task_list_update", taskListSnapshot: snapLegacy };
      }
    }
  }
  return { kind: "next" };
}

/** Stream part "tool-error": a failed tool: response-tool recovery, ledger, PostToolUseFailure, repetition abort. */
export async function* handleToolError(
  part: StreamPart<"tool-error">,
  _turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { deps, signal, observer } = cx;
  // AI SDK emits this when tool execution throws/aborts before
  // producing a tool-result. Without this branch, the tool_call
  // log row has no matching tool_result and the EE judge never
  // sees the failure → silent ~1.6% pairing leak in prod DB.
  const errPart = part as {
    type: "tool-error";
    toolCallId: string;
    toolName: string;
    input?: unknown;
    error: unknown;
  };
  const tc: ToolCall = {
    id: errPart.toolCallId,
    type: "function",
    function: { name: errPart.toolName, arguments: JSON.stringify(errPart.input ?? {}) },
  };
  const errMsg =
    errPart.error instanceof Error
      ? errPart.error.message
      : typeof errPart.error === "string"
        ? errPart.error
        : JSON.stringify(errPart.error);
  const tr = { success: false, output: `[tool-error] ${errMsg}` };

  // A respond_* (response) tool that ERRORED still carries the
  // model's terminal answer in its call args — for response tools
  // execution is identity, so an execution failure is usually a
  // post-processing issue and the payload is intact. Recover it so
  // the turn is not left empty (textLength:0) and the answer is not
  // swallowed on turn-finalize. Mirrors the tool-call / tool-result
  // buffering above.
  if (isResponseTool(errPart.toolName)) {
    if (!attempt._pendingStructuredResponse && errPart.input && typeof errPart.input === "object") {
      const data = errPart.input as Record<string, unknown>;
      const _len = JSON.stringify(data).length;
      if (_len > attempt._pendingStructuredResponseLen) {
        attempt._pendingStructuredResponseLen = _len;
        attempt._pendingStructuredResponse = {
          taskType: getResponseTaskType(errPart.toolName) ?? errPart.toolName,
          data,
        };
      }
    }
    if (!attempt._pendingStructuredResponse) {
      // Nothing recoverable (args never parsed). Do NOT suppress F6
      // synthesis — let it produce a visible prose answer instead
      // of an empty turn.
      stream.responseToolCalled = false;
    }
  }

  // Settle pending-call ledger so we don't leak stale .tmp files.
  if (deps.pendingCalls) {
    const pending = attempt.activeToolCalls.find((t) => t.id === errPart.toolCallId);
    const callId = (pending as ToolCall & { _pendingCallId?: string })?._pendingCallId;
    if (callId) void deps.pendingCalls.end(callId, "settled").catch(() => {});
  }

  // Phase A4: mark the write-ahead tool_calls row as `errored`.
  // The post-stream appendMessages() path does NOT see tool-error
  // parts in the assistant message content (the SDK doesn't emit
  // them there), so without this explicit update the row would
  // remain `pending` after a clean tool failure.
  if (deps.session) {
    markToolCallErrored(deps.session.id, errPart.toolCallId, errMsg);
  }

  // Fire PostToolUseFailure so EE judge can record IGNORED outcome.
  {
    const failInput: PostToolUseFailureHookInput = {
      hook_event_name: "PostToolUseFailure",
      tool_name: errPart.toolName,
      tool_input: (errPart.input as Record<string, unknown>) ?? {},
      error: errMsg,
      session_id: deps.session?.id,
      cwd: deps.bash.getCwd(),
    };
    await deps.fireHook(failInput, signal).catch(hookFailed("PostToolUseFailure", deps.session?.id));
  }

  try {
    if (deps.session) {
      logInteraction(deps.session.id, "tool_result", {
        eventSubtype: errPart.toolName,
        data: { success: false, error: errMsg.slice(0, 500), reason: "tool-error" },
      });
    }
  } catch (logErr) {
    console.error(`[message-processor] interaction-log tool_result failed: ${(logErr as Error)?.message}`);
  }

  notifyObserver(observer?.onToolFinish, { toolCall: tc, toolResult: tr, timestamp: Date.now() });
  yield { type: "tool_result", toolCall: tc, toolResult: tr };

  // Tool-call perseveration guard. After N consecutive identical
  // (toolName, args, error) triples, abort the streaming loop
  // before TPM rate limits do (session 080fe2fcbf24).
  const repetition = recordToolRepetitionError(deps.session?.id ?? null, errPart.toolName, errPart.input, errMsg);
  if (repetition.shouldAbort) {
    const abortMsg = buildToolRepetitionAbortMessage(errPart.toolName, repetition.runLength, errMsg);
    try {
      if (deps.session) {
        logInteraction(deps.session.id, "error", {
          eventSubtype: "tool_repetition_abort",
          data: {
            toolName: errPart.toolName,
            runLength: repetition.runLength,
            errorPreview: errMsg.slice(0, 200),
          },
        });
      }
    } catch (logErr) {
      console.error(`[message-processor] interaction-log tool_repetition_abort failed: ${(logErr as Error)?.message}`);
    }
    notifyObserver(observer?.onError, { message: abortMsg, timestamp: Date.now() });
    yield { type: "error", content: abortMsg, isAuthError: false };
    yield { type: "done" };
    return { kind: "end" };
  }
  return { kind: "next" };
}

/** Stream part "tool-approval-request": an SDK approval request this host cannot resume (unreachable by construction). */
export async function* handleToolApprovalRequest(
  part: StreamPart<"tool-approval-request">,
  _turn: TurnState,
  _attempt: AttemptState,
  _stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { deps } = cx;
  // Unreachable by construction: every executable tool gets
  // needsApproval=false in the wrap loop above, because approval is
  // host-owned inside execute (tool-approval.ts). An SDK approval ends
  // the loop with a tool-call this host cannot resume (the old
  // "[Payment approved]" resume dropped it — no tool-result ever
  // reached the model), so if a tool ever slips through, say so.
  const approvalPart = part as unknown as { toolCall?: { toolCallId?: string; toolName?: string } };
  const pausedTool = approvalPart.toolCall?.toolName ?? "unknown";
  logger.error("orchestrator", "Unexpected SDK tool-approval-request — host cannot resume it", {
    toolName: pausedTool,
    toolCallId: approvalPart.toolCall?.toolCallId,
    sessionId: deps.session?.id,
  });
  yield {
    type: "error",
    content: `Internal error: tool ${pausedTool} paused for an SDK approval this CLI cannot resume; the call did not run.`,
    isAuthError: false,
  };
  return { kind: "next" };
}

/**
 * Handles one fullStream part. Lifecycle parts notify the observer here; every other
 * kind goes to its handler. The caller (runStreamAttempt) returns from inside its
 * for-await loop on `restart` and `end`.
 */
export async function* handleStreamPart(
  part: TextStreamPart<ToolSet>,
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { observer } = cx;
  switch (part.type) {
    // SDK callbacks can run ahead of this consumer. Ordered lifecycle
    // parts ensure JSON observers flush text after receiving it.
    case "start-step":
      stream.observedStepNumber++;
      notifyObserver(observer?.onStepStart, { stepNumber: stream.observedStepNumber, timestamp: Date.now() });
      return { kind: "next" };
    case "finish-step":
      notifyObserver(observer?.onStepFinish, {
        stepNumber: Math.max(stream.observedStepNumber, 0),
        timestamp: Date.now(),
        finishReason: getFinishReason(part),
        usage: getUsage(part),
      });
      return { kind: "next" };
    case "text-delta":
      return yield* handleTextDelta(part, turn, attempt, stream, cx);

    case "reasoning-delta":
      return yield* handleReasoningDelta(part, turn, attempt, stream, cx);

    case "tool-call":
      return yield* handleToolCall(part, turn, attempt, stream, cx);

    case "tool-result":
      return yield* handleToolResult(part, turn, attempt, stream, cx);

    case "tool-error":
      return yield* handleToolError(part, turn, attempt, stream, cx);

    case "tool-approval-request":
      return yield* handleToolApprovalRequest(part, turn, attempt, stream, cx);

    case "error":
      return yield* handleErrorPart(part, turn, attempt, stream, cx);

    case "abort":
      return yield* handleAbortPart(part, turn, attempt, stream, cx);
  }
  return { kind: "next" };
}
