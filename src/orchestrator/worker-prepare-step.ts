// worker-prepare-step.ts — one job: build the prompt a worker's next SDK step sends (owner and
// host messages, task-context projection, B3 compaction, sticky annotations, gate fit).

import type { ModelMessage, PrepareStepFunction, ToolSet } from "ai";
import { getSelfVerifyJobManager } from "../mcp/self-verify-runner.js";
import { buildConvergenceMirror } from "./convergence-mirror.js";
import { injectOwnerMessages } from "./delegation-mailbox.js";
import {
  buildScopeReminder,
  type ComplexitySize,
  cadenceForSize,
  StickyAnnotations,
  shouldInjectReminder,
  shouldInjectSoftWarn,
} from "./scope-reminder.js";
import { recordCompaction } from "./session-experience.js";
import { noteElidedForCap, refreshWorkerToolOutputBudget } from "./sub-agent-cap.js";
import { applyAnthropicPromptCaching, compactSubAgentMessages } from "./subagent-compactor.js";
import { foldMidConversationSystemMessages } from "./system-message-fold.js";
import { projectTaskContext } from "./task-context.js";
import type { WorkerCallEnv, WorkerCallState } from "./worker-call-state.js";
import type { WorkerContextFit } from "./worker-context-fit.js";
import type { WorkerStopWhen } from "./worker-stop-when.js";

/**
 * Round 2 fix (G1-adjacent MEDIUM): the sub-agent `prepareStep` callback used
 * to fold mid-conversation system messages ONLY when
 * `childRuntime.modelId.startsWith("claude")` — a non-Claude sub-agent child
 * got them raw. The main tool-engine.ts path (see its own
 * `foldMidConversationSystemMessages` call, right before
 * `applyAnthropicPromptCaching`) already applies the fold unconditionally,
 * for every provider, and only lets the CACHING half self-gate on the model
 * id (`applyAnthropicPromptCaching` already returns its input untouched for
 * a non-Claude model — see its own `if (!modelId.startsWith("claude")) return
 * messages` guard in subagent-compactor.ts). Extracted here (mirroring the
 * pattern already used for `selectRawToolSet` in tool-engine.ts) so the
 * composition is directly unit-testable without mocking the whole streaming
 * call. Exported for the test.
 */
export function prepareSubAgentPromptMessages(messages: readonly ModelMessage[], modelId: string): ModelMessage[] {
  return applyAnthropicPromptCaching(foldMidConversationSystemMessages(messages), modelId);
}

/** One prepareStep per worker call: it owns that call's host notices and sticky annotations. */
export function createWorkerPrepareStep(
  env: WorkerCallEnv,
  st: WorkerCallState,
  fit: WorkerContextFit,
  stop: Pick<WorkerStopWhen, "_subCeiling" | "_subCounterKey">,
): PrepareStepFunction<ToolSet> {
  const { deps, prepared, childRuntime, taskContext, taskCaps, subMessagesForCall, compactThreshold, compactKeepLast } =
    env;
  const { checkChildContext, makePersistSubArtifact, fitToGateCeiling } = fit;
  const { _subCeiling, _subCounterKey } = stop;
  const selfVerifyNotices: string[] = [];
  // Task 4b — per-step annotations (scope reminder, convergence mirror) are
  // re-applied on every later step so each request is the previous one plus
  // a new tail (prompt-cache stability). One instance per worker run.
  const stickyAnnotations = new StickyAnnotations();
  return async ({ messages, stepNumber }) => {
    // SDK input = [...subMessagesForCall, ...responseMessages so far]; count
    // BEFORE owner-message injection adds host messages to the view.
    const responseCountAtStep = Math.max(0, messages.length - subMessagesForCall.length);
    if (prepared.request.artifactJobPath)
      messages = await injectOwnerMessages(prepared.request.artifactJobPath, messages);
    // Self-verify completion notices (selfverify_start runs in this process):
    // carried on every later step like owner messages, so no polling.
    selfVerifyNotices.push(...getSelfVerifyJobManager().consumeCompletionNotices());
    if (selfVerifyNotices.length)
      messages = [
        ...messages,
        ...selfVerifyNotices.map((notice) => ({ role: "user" as const, content: `[host-notice] ${notice}` })),
      ];
    taskContext.alignCwd(prepared.childBash.getCwd());
    const taskBrief = messages.find((m) => m.role === "user");
    taskContext.working.setProtection({ pinned: taskBrief ? [taskBrief] : [] });
    taskContext.working.setSource(messages);
    if (taskContext.enabled) messages = taskContext.working.project(messages);
    if (stepNumber > 0) taskContext.observe(messages);
    if (stepNumber < 1) {
      // Breakpoint on step 0 too (the main loop marks every step): without
      // it the first request writes no Anthropic cache entry, so step 1
      // re-pays system + tools + brief at full price.
      const projected = applyAnthropicPromptCaching(
        fitToGateCeiling(projectTaskContext(messages, taskContext), stepNumber),
        childRuntime.modelId,
      );
      checkChildContext(projected, stepNumber);
      refreshWorkerToolOutputBudget(prepared.subAgentCapState, projected);
      st.lastStepView = { messages: projected, responseCount: responseCountAtStep };
      return { messages: projected };
    }
    // Internal multi-step loop: AI-SDK accumulates streamed reasoning
    // parts into in-flight assistant history and re-POSTs them on the
    // next step within the same streamText call — orchestrator-level
    // strip at call setup never sees this. Strip per step too via the
    // capability hook (identity for providers without the quirk).
    const stripped = taskCaps.sanitizeHistory(messages) as typeof messages;
    // G1 + G2 — pass the sub-agent's model context window so the
    // compactor can use a token-aware threshold and shrink the keep
    // window when the prompt is near the ceiling.
    const childCtxWindow = childRuntime.modelInfo?.contextWindow ?? 0;
    // Idea 3: support KEEP_TOOL_IDS even in sub-agent loops (if the token
    // reached the child history via injected reminder or prior context).
    let subKeepToolIds: string[] = [];
    for (const m of stripped as any[]) {
      const c = m?.content;
      const texts: string[] = [];
      if (typeof c === "string") texts.push(c);
      if (Array.isArray(c)) for (const p of c) if (typeof p?.text === "string") texts.push(p.text);
      const joined = texts.join(" ");
      const mKeep = joined.match(/KEEP_TOOL_IDS\s*[:=]\s*([a-z0-9_, -]+)/i);
      if (mKeep) {
        subKeepToolIds = mKeep[1]
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      }
    }

    const persistSubArtifact = makePersistSubArtifact(stepNumber);

    // T1.1 + T1.2 — reasoning models (DeepSeek V4 Flash, R1) emit 2K-5K
    // CoT tokens per turn that accumulate across the multi-step loop.
    // Strip old reasoning and compact earlier (ratio 0.3 vs 0.5) to
    // cut ~40-60% of cumulative input tokens.
    const isReasoningModel = childRuntime.modelInfo?.reasoning === true;
    const compacted = compactSubAgentMessages(stripped, {
      thresholdChars: compactThreshold,
      keepLastTurns: compactKeepLast,
      contextWindowTokens: childCtxWindow,
      contextFillRatio: isReasoningModel ? 0.3 : undefined,
      keepToolIds: [...new Set([...subKeepToolIds, ...taskContext.working.retainedToolIds()])],
      persistArtifact: persistSubArtifact,
      stripOldReasoning: isReasoningModel,
      // Keep both dedup ledgers honest: anything elided here left the
      // model's view, so no pointer from either layer may name it any more.
      onElide: (ids) => {
        noteElidedForCap(prepared.subAgentCapState, ids);
        deps.getCrossTurnDedup()?.noteElided(ids);
      },
    });
    if (compacted !== stripped) recordCompaction(stepNumber);
    // Re-append earlier steps' annotations AFTER compaction (a stubbed
    // result loses its note — a deliberate one-time rewrite) and BEFORE
    // this step's attaches, so the bytes match what was sent before.
    const annotated = stickyAnnotations.reapply(compacted);
    // Phase 4A — scope reminder injection for the sub-agent loop.
    // Mirror of the top-level wiring in message-processor.ts:
    // K = cadenceForSize(size) where size defaults to "medium" because
    // the sub-agent has no PIL ctx of its own (matches 4B sub-agent
    // ceiling that uses ("general", "medium") above). Original prompt
    // is `prepared.request.prompt`. Session id reuses the sub-agent
    // counter key so soft-warn fires at most once per sub-agent call.
    const _subSize: ComplexitySize = "medium";
    const _subK = cadenceForSize(_subSize);
    const _subShouldRemind = shouldInjectReminder(stepNumber, _subK);
    const _subShouldWarn = shouldInjectSoftWarn(stepNumber, _subCeiling, _subCounterKey);
    const finalMessages = (() => {
      if (_subShouldRemind || _subShouldWarn) {
        const _baseReminder = buildScopeReminder({
          step: stepNumber,
          ceiling: _subCeiling,
          taskType: "general",
          size: _subSize,
          originalPrompt: prepared.request.prompt,
        });
        // Same wording fix as tool-engine.ts: this reminder halts nothing,
        // so it must not read as a quota. A sub-agent run measured on
        // 2026-09-09 (session e28336959a62) stopped mid-task and reported
        // "hết budget" — out of budget — with no budget configured and
        // nothing having cut the run.
        const _reminder = _subShouldWarn ? `[scope check — not a limit] ${_baseReminder}` : _baseReminder;
        return stickyAnnotations.attach(annotated, _reminder);
      }
      return annotated;
    })();
    // Convergence mirror — sub-agent path. Same primitive as the top-level
    // tool loop (tool-engine.ts prepareStep): reflect this delegation's own
    // tool-call history so the sub-agent can spot circling without
    // converging. Agent-first — observes + suggests, never blocks.
    const _subMirrorNote = buildConvergenceMirror(messages, { stepNumber });
    const finalMessagesWithMirror = _subMirrorNote
      ? stickyAnnotations.attach(finalMessages, _subMirrorNote)
      : finalMessages;

    // Round 2 fix (G1-adjacent MEDIUM): see `prepareSubAgentPromptMessages`'s
    // doc comment above — folds for every provider now, not Claude-only.
    const preparedMessages = prepareSubAgentPromptMessages(finalMessagesWithMirror, childRuntime.modelId);
    const projected = fitToGateCeiling(projectTaskContext(preparedMessages, taskContext), stepNumber);
    checkChildContext(projected, stepNumber);
    refreshWorkerToolOutputBudget(prepared.subAgentCapState, projected);
    st.lastStepView = { messages: projected, responseCount: responseCountAtStep };
    return { messages: projected };
  };
}
