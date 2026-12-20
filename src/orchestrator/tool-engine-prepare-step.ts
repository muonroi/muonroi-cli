// The top-level streamText `prepareStep` of one executeToolEngine stream call
// (phase-2 split, docs/superpowers/plans/2026-12-19-tool-engine-phase2.md):
// history replay, steering injection, scope / repetition / completion reminders,
// capability sanitizing, B4 compaction with hysteresis and the compaction consult,
// and prompt caching. Moved verbatim from tool-engine.ts with computeEnvelopeChars;
// turn / attempt / stream-call locals are read through the tool-engine-state objects.
// Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage, PrepareStepFunction, ToolSet } from "ai";
import { recordArtifact } from "../ee/artifact-cache.js";
import { getDefaultEEClient } from "../ee/intercept.js";
import { isMetaAnalysisPrompt } from "../pil/layer6-output.js";
import type { ProviderCapabilities } from "../providers/capabilities.js";
import { logger } from "../utils/logger.js";
import { getTopLevelCompactWindowFraction } from "../utils/settings";
import { consumeProactiveCompact, getCompactionFocus } from "./compact-request.js";
import { evaluateCompactionConsult } from "./compaction-consult.js";
import { readContextPreservation } from "./context-preservation.js";
import { buildConvergenceMirror } from "./convergence-mirror.js";
import type { HistoryReplay, RequestHistory } from "./request-history.js";
import type { StickyAnnotations } from "./scope-reminder.js";
import { recordCompaction, recordElision } from "./session-experience.js";
import { noteElidedForCap } from "./sub-agent-cap.js";
import {
  applyCompactionHysteresis,
  compactSubAgentMessages,
  cumulativeMessageChars,
  estimateCompactionPressure,
} from "./subagent-compactor.js";
import type { TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import { coalesceReadOnlyMessages } from "./tool-engine-history.js";
import type { AttemptState, StepCx, StreamCallState, TurnState } from "./tool-engine-state.js";
import { batchingReminder, compactNoteOrPlain, preWarn, scopeReminder } from "./tool-engine-step-reminders.js";
import { finalizeStep } from "./tool-engine-step-seal.js";

/**
 * F2 — approximate the char cost of the FIXED prompt envelope (system +
 * tools JSON-Schema) that streamText re-sends on every step. Used to feed
 * the compactor a realistic total-prompt size so it fires when billed input
 * is actually large, not when only `messages[]` is.
 */
function computeEnvelopeChars(system: unknown, tools: unknown): number {
  let n = 0;
  if (typeof system === "string") n += system.length;
  else if (system && typeof system === "object") {
    try {
      n += JSON.stringify(system).length;
    } catch (err) {
      // Best-effort estimate: an unserializable system prompt adds 0. Debug — per step.
      logger.debug("orchestrator", "compaction envelope: system prompt not serializable", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (tools && typeof tools === "object") {
    try {
      n += JSON.stringify(tools).length;
    } catch (err) {
      // Best-effort estimate: unserializable tool schemas add 0. Debug — per step.
      logger.debug("orchestrator", "compaction envelope: tool schemas not serializable", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return n;
}

/** Values of the enclosing stream call that the prepareStep closure reads. */
export interface PrepareStepContext {
  deps: MessageProcessorDeps;
  signal: ToolEngineArgs["signal"];
  userMessage: ToolEngineArgs["userMessage"];
  isChitchat: ToolEngineArgs["isChitchat"];
  _stepCeiling: ToolEngineArgs["_stepCeiling"];
  _naturalCeiling: ToolEngineArgs["_naturalCeiling"];
  _ceilingTaskType: ToolEngineArgs["_ceilingTaskType"];
  _ceilingSize: ToolEngineArgs["_ceilingSize"];
  _ceilingSessionId: string;
  taskContext: TaskContext;
  steerEnabled: boolean;
  tools: ToolSet;
  READ_ONLY_TOOLS: Set<string>;
  turnCaps: ProviderCapabilities;
  systemForModel: unknown;
  capturePromptBreakdown: (messages: readonly ModelMessage[], stepNumber?: number) => void;
  topLevelCompactThreshold: number;
  topLevelCompactKeepLast: number;
  topLevelCompactTailBudget: number;
  compactHysteresis: number;
  stickyAnnotations: StickyAnnotations;
  requestHistory: RequestHistory | undefined;
  historyScope: string;
  historyReplay: HistoryReplay | undefined;
}

/** Builds the stream call's `prepareStep`. */
export function createPrepareStep(
  turn: TurnState,
  attempt: AttemptState,
  stream: StreamCallState,
  cx: PrepareStepContext,
): PrepareStepFunction<ToolSet> {
  const {
    deps,
    userMessage,
    taskContext,
    tools,
    turnCaps,
    systemForModel,
    topLevelCompactThreshold,
    topLevelCompactKeepLast,
    topLevelCompactTailBudget,
    compactHysteresis,
    stickyAnnotations,
    requestHistory,
    historyScope,
    historyReplay,
  } = cx;
  return async ({ stepNumber: sn, messages: stepMessages }) => {
    if (taskContext.working.active()) await taskContext.refreshProtection();
    const preservation = readContextPreservation(stepMessages);
    if (
      preservation.preserveFullContext ||
      preservation.keepToolIds.length > 0 ||
      taskContext.working.active() ||
      taskContext.working.retainedToolIds().length > 0
    ) {
      requestHistory?.clear();
      if (historyReplay) {
        stepMessages = historyReplay.restore(stepMessages);
        stream.historyReplayRestored = true;
      }
    }
    taskContext.working.setSource(stepMessages);
    if (taskContext.enabled) stepMessages = taskContext.working.project(stepMessages);
    attempt.chunksThisStep = 0;
    if (deps.isSubSession) {
      logger.info("orchestrator", "Sub-session executing tool round", {
        stepNumber: sn,
        maxToolRounds: deps.maxToolRounds,
      });
      deps.emitSubagentStatus({
        agent: "sub-session",
        description: `Running sub-session task...`,
        detail: `[Sub-Session] Executing tool round ${sn + 1} of ${deps.maxToolRounds}...`,
      });
    }
    const withSteers = (r: { messages?: typeof stepMessages }): { messages?: typeof stepMessages } =>
      finalizeStep(turn, attempt, cx, { sn, stepMessages, mirrorNote: _mirrorNote }, r);
    // Compute the mirror once per prepareStep call. Empty on early steps
    // or when there's no overlap signal — see buildConvergenceMirror.
    const _mirrorNote = buildConvergenceMirror(stepMessages, { stepNumber: sn });
    const stripped = turnCaps.sanitizeHistory(stepMessages) as typeof stepMessages;
    // Task 4b — every attach site below runs on the post-compaction
    // view: re-append earlier steps' annotations FIRST, then attach.
    const stickyAttach = (msgs: ModelMessage[], note: string): ModelMessage[] =>
      stickyAnnotations.attach(stickyAnnotations.reapply(msgs), note);

    // Agent-controlled veto (PRESERVE) or lighter selective keep (KEEP_TOOL_IDS) for this turn's B4 compaction.
    // PRESERVE_FULL_CONTEXT skips the compactor entirely (full history).
    // KEEP_TOOL_IDS: id1,id2 (from prior stub " (id=...) ") protects only those specific tool results
    // without the cost of a full veto. Parsed from reasoning or assistant note.
    const { preserveFullContext: hasPreserve, keepToolIds: preservationIds } = readContextPreservation(stripped);
    const keepToolIds = [...new Set([...preservationIds, ...taskContext.working.retainedToolIds()])];
    const currentTurnToolIds: string[] = [];
    for (let i = stepMessages.length - 1; i >= 0; i--) {
      const message = stepMessages[i]!;
      if (message.role === "user") break;
      if (message.role !== "tool" || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === "tool-result") currentTurnToolIds.push(part.toolCallId);
      }
    }
    // A replay may omit entire old tool pairs. Once explicitly pinned,
    // keep the restored prefix for this turn; the compactor's history
    // slice runs before its per-result KEEP filtering and could drop
    // that restored pair again (cross-turn-request-history: old-0).
    if (
      hasPreserve ||
      (stream.historyReplayRestored && (historyReplay?.savedChars ?? 0) > 0 && keepToolIds.length > 0)
    ) {
      return withSteers({ messages: stripped });
    }

    // F2 — envelope = system prompt + JSON-Schema of every tool
    // re-sent on every step. Without this the threshold check
    // ignored 20-50K of fixed prompt overhead and the compactor
    // sat dormant just below its limit while billed input climbed.
    //
    // Task 4b — retained step annotations are re-sent on every step
    // but are absent from `stripped` (the SDK history), so count them
    // here too: one addend feeds the compactor, its C3 predictor, the
    // hysteresis size (currChars) and the pre-compaction warning.
    const envelopeChars = computeEnvelopeChars(systemForModel, tools) + stickyAnnotations.retainedChars(stripped);
    // G1 + G2 — feed the model's context window so the compactor
    // can pick a token-aware threshold and shrink keepLastTurns
    // when the window is approaching its ceiling.
    const contextWindowTokens = turn.runtime.modelInfo?.contextWindow ?? 0;
    // Idea 4: fire-and-forget persist of elided tool outputs to EE (source=tool-artifact)
    // so retrieve_tool_result can rehydrate the full result from its ID.
    // Use process-level fallbacks (prepareStep closure does not directly expose outer cwd/session in this scope).
    const _cwd = process.cwd();
    const _sess: string | undefined = undefined; // best-effort; EE artifact still indexable by content + meta.toolCallId
    const persistArtifact = (toolCallId: string, toolName: string, fullContent: string, reason: string) => {
      // Local-first: record the FULL output in-process so ee_query can
      // rehydrate it even if EE is down (the EE extract below caps at 8k
      // and needs the network; the cache keeps up to 200k, no network).
      recordArtifact(toolCallId, toolName, fullContent);
      // Lived-experience telemetry: count this elision so a later
      // "cảm nhận trong CLI" question answers from data, and so the
      // post-compaction note can list what it just stubbed.
      recordElision(toolCallId, toolName, fullContent.length, sn);
      try {
        getDefaultEEClient()
          .extract(
            {
              transcript: fullContent.slice(0, 8000),
              projectPath: _cwd,
              meta: {
                source: "tool-artifact",
                toolCallId,
                toolName,
                reason,
                sessionId: _sess,
                elidedAtStep: sn,
              },
            },
            AbortSignal.timeout(700),
          )
          .catch((err: unknown) => {
            // Fail-open: the elision already happened; EE ingest is a bonus.
            logger.debug("orchestrator", "[tool-engine] EE extract of elided tool artifact failed", {
              toolCallId,
              toolName,
              error: (err as Error)?.message,
            });
          });
      } catch (err) {
        // Fail-open: a synchronous EE client fault must not block the elision.
        logger.debug("orchestrator", "[tool-engine] EE extract of elided tool artifact threw", {
          toolCallId,
          toolName,
          error: (err as Error)?.message,
        });
      }
    };
    // T1.1 + T1.2 — reasoning models (DeepSeek V4 Flash, R1) emit 2K-5K
    // CoT tokens per turn that accumulate across the multi-step loop.
    // Strip old reasoning and compact earlier to cut cumulative input.
    // Small-context reasoning models (< 100K) use ratio 0.2 (fire at
    // 20% fill) because their per-step overhead (system + tools + CoT)
    // already consumes ~30-40% of the window, leaving little headroom.
    const isReasoningModel = turn.runtime.modelInfo?.reasoning === true;
    const reasoningFillRatio = isReasoningModel
      ? contextWindowTokens > 0 && contextWindowTokens < 100_000
        ? 0.2
        : 0.3
      : undefined;
    // C1 — resolve the preservation focus the MAIN-CONTEXT agent stated
    // via the `compact` tool. Before this, `consumeProactiveCompact()`
    // below read `instructions` and threw it away: the agent could say
    // HOW to compact and the answer never reached the compactor.
    const resolveFocusNote = (override?: string | null): string | undefined => {
      try {
        const f = (typeof override === "string" && override.trim() ? override : null) ?? getCompactionFocus();
        return f && f.trim().length > 0 ? f : undefined;
      } catch (err) {
        logger.warn("orchestrator", "[tool-engine] compaction focus lookup failed", {
          error: (err as Error)?.message,
        });
        return undefined; // fail open — compact exactly as before
      }
    };
    const compactOptsBase = () => ({
      thresholdChars: topLevelCompactThreshold,
      // Rec #1 (cheap part): on meta/self-eval turns keep a couple more
      // trailing tool turns verbatim — those carry the reasoning the
      // agent is being asked to reflect on, and over-eliding them is
      // exactly what starves a self-evaluation. One boolean, no new
      // detection logic (isMetaAnalysisPrompt already gates layer3/5).
      keepLastTurns: topLevelCompactKeepLast + (isMetaAnalysisPrompt(userMessage) ? 2 : 0),
      label: "top-level",
      envelopeChars,
      contextWindowTokens,
      contextFillRatio: getTopLevelCompactWindowFraction() ?? reasoningFillRatio,
      keepToolIds: [...keepToolIds, ...currentTurnToolIds],
      stripOldReasoning: isReasoningModel,
      tailBudgetChars: topLevelCompactTailBudget,
    });
    // Options are spelled ONCE in compactOptsBase so the C3 predictor
    // (estimateCompactionPressure) and the compaction it predicts cannot
    // drift apart. persistArtifact is deliberately NOT in the base: the
    // predictor must not persist anything, only this real run may.
    const runCompaction = (focusOverride?: string | null): ModelMessage[] => {
      const compacted = compactSubAgentMessages(stripped, {
        ...compactOptsBase(),
        focusNote: resolveFocusNote(focusOverride),
        persistArtifact,
        // Deliberately NOT in compactOptsBase, for the same reason
        // persistArtifact is not: the base is shared with the C3
        // predictor (estimateCompactionPressure), which only re-derives
        // the cut point — it elides nothing. A side-effecting callback
        // in shared options would invalidate dedup ledgers for results
        // still in the model's view, forcing re-serves that fix nothing.
        // Only the run that actually rewrites history may report.
        //
        // Anything elided HERE did leave the model's view, so no pointer
        // from either layer may name it any more. This is the path the
        // `compact` tool forces, and the one that preceded the measured
        // nine-call dead-pointer loop.
        onElide: (ids) => {
          if (turn._topLevelCapState) noteElidedForCap(turn._topLevelCapState, ids);
          deps.crossTurnDedup?.noteElided(ids);
        },
      });
      if (
        compacted !== stripped &&
        !taskContext.working.active() &&
        keepToolIds.length === 0 &&
        turn.pendingSteers.length === 0
      ) {
        requestHistory?.remember(deps.messages, compacted, historyScope);
      }
      return compacted;
    };

    // O3 — compaction hysteresis (holds the frozen compacted prefix
    // between compactions so the provider prompt-cache prefix stays
    // byte-stable across steps instead of breaking as the keepLast
    // boundary slides). See applyCompactionHysteresis.
    const currChars = cumulativeMessageChars(stripped) + envelopeChars;
    // Proactive compaction (agent called the `compact` tool). Consume the
    // one-shot request and FORCE a compaction this step, bypassing the
    // hysteresis threshold — the agent explicitly asked to shed context,
    // so a one-time cache-prefix break is the intended trade. Re-seed the
    // hysteresis state to the fresh compacted prefix so the following
    // steps hold it steady (no per-step churn) until it grows again.
    const _proactiveCompact = consumeProactiveCompact();
    let compacted: ModelMessage[];
    if (_proactiveCompact) {
      const _forced = runCompaction(_proactiveCompact.instructions);
      const _didForce = _forced !== stripped;
      compacted = _forced;
      stream.hysteresisState = _didForce
        ? { frozenCompacted: _forced, frozenStrippedLen: stripped.length, lastCompactTriggerChars: currChars }
        : stream.hysteresisState;
      if (_didForce) {
        recordCompaction(sn);
        deps.noteDeliberateCompaction?.();
      }
      try {
        const _arPc = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
          | { emitEvent: (e: unknown) => void }
          | undefined;
        _arPc?.emitEvent({
          t: "event",
          kind: "toast",
          level: "info",
          text: _didForce
            ? "đã nén ngữ cảnh theo yêu cầu của agent — tiếp tục tác vụ"
            : "agent yêu cầu nén nhưng chưa có gì để nén — tiếp tục",
        });
      } catch (err) {
        // Toast is best-effort; the compaction itself already happened.
        logger.debug("orchestrator", "[tool-engine] proactive-compaction toast emit failed", {
          error: (err as Error)?.message,
          step: sn,
        });
      }
    } else {
      // C3 — an AUTOMATIC compaction must ask the main-context agent
      // first. Compute (read-only, no side effects) whether one would
      // elide anything on this step, then let the pure policy decide
      // whether we can afford to defer it by exactly one step.
      // Fail-open in every direction: any fault here degrades to the
      // pre-existing behaviour (compact silently, as before).
      let _consult: ReturnType<typeof evaluateCompactionConsult> = null;
      try {
        if (!stream.compactConsultAskedThisTurn && !getCompactionFocus()) {
          const _pressure = estimateCompactionPressure(stripped, compactOptsBase());
          _consult = evaluateCompactionConsult({
            wouldCompact: _pressure.wouldCompact,
            alreadyAsked: stream.compactConsultAskedThisTurn,
            agentFocus: getCompactionFocus(),
            ctxFill: _pressure.ctxFill,
            contextWindowTokens,
            estPromptTokens: _pressure.estPromptTokens,
            stepNumber: sn,
            carriedPrefixReplayed: (historyReplay?.savedChars ?? 0) > 0 && !stream.historyReplayRestored,
          });
        }
      } catch (err) {
        logger.warn("orchestrator", "[tool-engine] compaction consult evaluation failed", {
          error: (err as Error)?.message,
          step: sn,
        });
        _consult = null;
      }

      if (_consult?.action === "defer") {
        // Hand this step back UN-compacted with the question attached.
        // The compaction happens on the next step, honouring whatever
        // focus the agent states (see resolveFocusNote above).
        stream.compactConsultAskedThisTurn = true;
        return withSteers({ messages: stickyAttach(stripped, _consult.note) });
      }

      const _hyst = applyCompactionHysteresis({
        stripped,
        currChars,
        hysteresis: compactHysteresis,
        state: stream.hysteresisState,
        runCompaction,
      });
      compacted = _hyst.compacted;
      stream.hysteresisState = _hyst.state;
      // Count only ACTUAL (re)compactions, not held-boundary steps — the
      // compaction counter drives the cache-churn telemetry this fixes.
      if (_hyst.didRecompact) {
        recordCompaction(sn);
        deps.noteDeliberateCompaction?.();
      }

      if (_consult?.action === "ask-and-compact" || _consult?.action === "compact-at-turn-start") {
        // The compaction already ran above, and the note says so rather
        // than promising a deferral that did not happen. Either no
        // headroom to wait (ask-and-compact), or step 0 of a turn with no
        // replayed prefix, where a deferral re-sends the whole carried-in
        // history uncached and
        // rewrites it on step 1 (compact-at-turn-start). The flag also
        // stops a later step re-consulting on the UN-compacted `stripped`
        // and handing the full history back mid-turn.
        stream.compactConsultAskedThisTurn = true;
        return withSteers({
          messages: stickyAttach(coalesceReadOnlyMessages(compacted), _consult.note),
        });
      }
    }

    const coalesced = coalesceReadOnlyMessages(compacted);
    // (recordCompaction already handled per-branch above.)
    const s: StepCx = {
      sn,
      stepMessages,
      mirrorNote: _mirrorNote,
      stripped,
      stickyAttach,
      hasPreserve,
      keepToolIds,
      currentTurnToolIds,
      envelopeChars,
      compacted,
      coalesced,
    };
    return withSteers(preWarn(s, cx) ?? batchingReminder(s, cx) ?? scopeReminder(s, cx) ?? compactNoteOrPlain(s));
  };
}
