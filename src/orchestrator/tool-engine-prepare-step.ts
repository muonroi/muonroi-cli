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
import { completionScopeGuidance, ownedCompletionScope } from "./completion-scope.js";
import { readContextPreservation } from "./context-preservation.js";
import { buildConvergenceMirror } from "./convergence-mirror.js";
import { buildRepetitionReminder, shouldInjectRepetitionReminder } from "./repetition-detector.js";
import type { HistoryReplay, RequestHistory } from "./request-history.js";
import {
  buildCheckpointReminder,
  buildScopeReminder,
  type ComplexitySize,
  cadenceForSize,
  type StickyAnnotations,
  shouldInjectCeilingCrossing,
  shouldInjectReminder,
  shouldInjectSoftWarn,
  shouldPreWarnCompaction,
} from "./scope-reminder.js";
import { formatElisionManifest, recordCompaction, recordElision } from "./session-experience.js";
import { planSteerInjection } from "./steer-inbox.js";
import { noteElidedForCap } from "./sub-agent-cap.js";
import {
  applyAnthropicPromptCaching,
  applyCompactionHysteresis,
  compactSubAgentMessages,
  cumulativeMessageChars,
  estimateCompactionPressure,
} from "./subagent-compactor.js";
import { foldMidConversationSystemMessages } from "./system-message-fold.js";
import { projectTaskContext, type TaskContext } from "./task-context.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import { coalesceReadOnlyMessages } from "./tool-engine-history.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";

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
    signal,
    userMessage,
    isChitchat,
    _stepCeiling,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
    _ceilingSessionId,
    taskContext,
    steerEnabled,
    tools,
    READ_ONLY_TOOLS,
    turnCaps,
    systemForModel,
    capturePromptBreakdown,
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
    // --- Live-queue steering injection ---------------------------
    // Drain the UI steer queue ONCE per prepareStep call (sn >= 1),
    // accumulate into pendingSteers, and graft pendingSteers onto the
    // messages this step returns. Dedup-by-content makes re-appending
    // idempotent even if a stall-reprompt restart re-reads history.
    const withSteers = (r: { messages?: typeof stepMessages }): { messages?: typeof stepMessages } => {
      // Guard the drain on !signal.aborted too: planSteerInjection
      // already refuses to inject on abort, but draining still CLEARS
      // the UI queue — so on a (programmatic) abort we must not drain,
      // or a queued-but-uninjected message is lost (spec §143).
      const _drained = sn >= 1 && steerEnabled && !signal.aborted ? (deps.drainSteerMessages?.() ?? []) : [];
      const _newSteers = planSteerInjection({
        drained: _drained,
        aborted: signal.aborted,
        enabled: steerEnabled,
      });
      if (_newSteers.length > 0) {
        turn.pendingSteers.push(..._newSteers);
        deps.appendMidTurnMessages?.(_newSteers);
        try {
          const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          _ar?.emitEvent({
            t: "event",
            kind: "steer-inject",
            count: _newSteers.length,
            atStep: sn,
            runId: deps.getActiveRunId() ?? "",
          });
        } catch (emitErr) {
          logger.error("orchestrator", "steer-inject telemetry failed", { error: emitErr });
        }
      }
      const baseRes = (() => {
        if (turn.pendingSteers.length === 0) return r;
        const _base = r.messages ?? stepMessages;
        const _existingContents = new Set(
          _base
            .filter((m) => m.role === "user")
            .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))),
        );
        const steersToAdd = turn.pendingSteers.filter((s) => {
          const sContent = typeof s.content === "string" ? s.content : JSON.stringify(s.content);
          return !_existingContents.has(sContent);
        });
        if (steersToAdd.length === 0) return r;
        const insertIdx = _base.length;
        return {
          ...r,
          messages: [..._base.slice(0, insertIdx), ...steersToAdd, ..._base.slice(insertIdx)] as typeof stepMessages,
        };
      })();

      // Convergence mirror — a "you are here" note reflecting the
      // turn's own tool-call history so the model can spot when it is
      // circling the same concept without converging (session
      // d0fbdd730b08 burned 2M tokens on 5 angles of one bug). Agent-
      // first: this only OBSERVES + suggests ask_user/ee_query; it
      // never blocks. Computed once per step from the raw stepMessages.
      // Task 4b — re-append earlier steps' annotations before this
      // step's mirror/completion-scope attaches (idempotent: a site
      // that already reapplied + attached is left unchanged).
      if (baseRes.messages) baseRes.messages = stickyAnnotations.reapply(baseRes.messages);
      if (_mirrorNote && baseRes.messages) {
        baseRes.messages = stickyAnnotations.attach(baseRes.messages, _mirrorNote) as typeof stepMessages;
      }
      taskContext.alignCwd(deps.bash.getCwd());
      if (sn > 0) taskContext.observe(baseRes.messages ?? stepMessages);
      const _view = baseRes.messages ?? stickyAnnotations.reapply(stepMessages);
      const projected =
        isChitchat && !taskContext.working.active()
          ? _view
          : projectTaskContext(_view, taskContext, deps.executionRole);
      const completionScope = ownedCompletionScope(
        deps.bash.getCwd(),
        deps.session?.id,
        deps.executionRole,
        attempt.currentTurnFlowUsed,
      );
      const scoped = completionScope
        ? stickyAnnotations.attach(projected, completionScopeGuidance(completionScope))
        : projected;
      capturePromptBreakdown(scoped, sn);
      // Fold + cache markers run LAST, after every attach*/project* step:
      // attachReminderToMessages falls back to pushing a fresh system
      // message when the tail is not a tool result (step 0, user-steer
      // tails), which re-creates the mid-conversation system message the
      // provider rejects. Also covers the `r.messages === undefined` path.
      const prepared = applyAnthropicPromptCaching(
        foldMidConversationSystemMessages(scoped),
        turn.runtime.modelId,
      ) as typeof stepMessages;
      return { ...baseRes, messages: prepared };
    };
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
    // Pre-compaction visibility: give the agent one step of notice
    // before B4 actually rewrites history into stubs. This is the
    // advance warning that was missing — agent can now decide to
    // summarize, finish, or request preservation. Fires when we did
    // NOT compact this step (compacted === stripped, restored by the
    const _preWarnChars = cumulativeMessageChars(stripped) + envelopeChars;
    if (coalesced === stripped && shouldPreWarnCompaction(_preWarnChars, topLevelCompactThreshold)) {
      const _cp = buildCheckpointReminder(sn);
      const _pre = `[pre-compaction warning at step ${sn} — next step(s) will likely rewrite older tool results to stubs (threshold ${topLevelCompactThreshold}, keepLast=${topLevelCompactKeepLast}). ${_cp} Keep working toward the goal: the host compacts and continues by itself, and the compact tool sheds old history now if useful.]`;
      return withSteers({ messages: stickyAttach(stripped, _pre) });
    }
    // ---- Read-only tool batching interceptor ----
    // The system prompt already instructs batching (BATCH ALL TOOL
    // CALLS — HARD RULE), but models like DeepSeek frequently ignore
    // it and emit 1 read-only call per step. This injects a concrete,
    // in-context reminder right before the next LLM call when the
    // previous step had ≤2 all-read-only tool calls. Cost: ~0 extra
    // context. Effect: reduces tool rounds 2-3x on the same work.
    if (sn >= 1) {
      let _lastAsst: (typeof stepMessages)[0] | null = null;
      for (let _i = stepMessages.length - 1; _i >= 0; _i--) {
        if (stepMessages[_i].role === "assistant") {
          _lastAsst = stepMessages[_i];
          break;
        }
      }
      if (_lastAsst && Array.isArray(_lastAsst.content)) {
        let _total = 0,
          _ro = 0;
        for (const _p of _lastAsst.content) {
          if ((_p as any).type === "tool-call") {
            _total++;
            if (READ_ONLY_TOOLS.has((_p as any).toolName as string)) _ro++;
          }
        }
        if (_total > 0 && _ro === _total && _total <= 2) {
          // Prefer the SINGLE-CALL multi-path form (read_file file_paths=[…])
          // over "parallel tool_calls": a batch of parallel tool_calls is
          // reshaped into sequential single-call turns for the kimi/glm/
          // deepseek-go cohort (splitParallelToolCalls) — which re-inflates
          // history and defeats the batching win. One read_file carrying N
          // paths is ONE tool_call → never split → the token cut holds on
          // every provider.
          const _b =
            deps.executionRole === "orchestrator"
              ? "[Tool batching: group independent exposed coordination calls when useful. Delegate substantive inspection, audits and probes to eligible workers; do not probe missing work tools. Pending background jobs require ending the turn, not repeated polling.]"
              : `[Tool batching: you called ${_total} read-only tool(s) one-at-a-time — each extra call re-sends the whole conversation, so N single reads cost O(N²) tokens. To read MULTIPLE files, call read_file ONCE with file_paths=["a","b","c"] — a SINGLE tool_call that no provider splits. For other read-only tools (grep, bash_output_get), emit all pending calls in ONE assistant turn. Do NOT sequence reads across steps.]`;
          // Attach to `coalesced` (the B4-compacted history), NOT `stripped`:
          // read-only tools (read_file/grep/…) are exactly what triggers this
          // reminder, and returning `stripped` here silently discarded the
          // compaction computed above — so on any loop where the model emits
          // ≤2 read-only calls per step (DeepSeek does this constantly) older
          // tool results were never elided and cumulative input grew unbounded.
          return withSteers({ messages: stickyAttach(coalesced, _b) });
        }
      }
    }
    // Phase 4A — scope reminder injection (REQ-005).
    // Cadence K = 3/5/8 for small/medium/large. Soft-warn fires
    // ONCE per session at floor(ceiling*0.7). Reminder lives in
    // the tool_result/system channel so B3/B4 compaction cannot
    // strip it (system-prompt path is unsafe at high step counts).
    // Ceiling reuses the 4B (task_type × size) matrix result
    // resolved above (`_stepCeiling`, `_ceilingTaskType`,
    // `_ceilingSize`, `_ceilingSessionId`) so the reminder and the
    // halt boundary agree on the same number.
    const _scopeSize: ComplexitySize = _ceilingSize;
    const _scopeK = cadenceForSize(_scopeSize);
    const _scopeCeiling = Math.max(1, _stepCeiling ?? deps.maxToolRounds ?? 30);
    const _scopeStep = sn;
    const _shouldRemind = shouldInjectReminder(_scopeStep, _scopeK);
    const _shouldWarn = shouldInjectSoftWarn(_scopeStep, _scopeCeiling, _ceilingSessionId);
    // Phase 5 Fix 5 (revised) — past the natural matrix ceiling the
    // orchestrator emits a STRONG re-anchor reminder, but only when
    //   (a) crossing the ceiling for the first time (one-shot), OR
    //   (b) hitting a normal cadence step (multiple of K).
    // Original Phase 5 Fix 5 fired on EVERY step past ceiling, which
    // on long-running sessions (e.g. step 77 / ceiling 6 in session
    // 1f29e238a816) produced 70+ redundant reminders that bloated
    // the tool_result channel and forced the model into a "YES still
    // on scope" loop on every tool call.
    const _pastNaturalCeiling = _scopeStep > _naturalCeiling;
    const _justCrossedCeiling = shouldInjectCeilingCrossing(_scopeStep, _naturalCeiling, _ceilingSessionId);
    const _pastCeilingAtCadence = _pastNaturalCeiling && _shouldRemind;
    // Fix #8 — self-repetition one-shot. Fires when the assistant
    // has opened the last 3 streamText steps with the same 4-word
    // phrase (e.g. "YES still on scope" — session 1f29e238a816
    // emitted 15 such bursts past ceiling). Reminder is attached
    // alongside (and before) any scope reminder so the model sees
    // the behavioural correction first.
    const _shouldRepeatReminder = shouldInjectRepetitionReminder(_ceilingSessionId);
    if (_shouldRemind || _shouldWarn || _justCrossedCeiling || _shouldRepeatReminder) {
      const _baseReminder = buildScopeReminder({
        step: _scopeStep,
        ceiling: _scopeCeiling,
        taskType: _ceilingTaskType,
        size: _scopeSize,
        originalPrompt: userMessage,
      });
      // Strong re-anchor only on the crossing event or a cadence step
      // past ceiling, not on every silent step in between.
      //
      // The wording is load-bearing and was measured wrong. It used to
      // open "[past natural budget — step N/M]" and tell the model to
      // "emit final answer NOW". Nothing here halts anything — the
      // matrix ceiling stopped being a halt source in Phase 5 Fix 5
      // (see the comment above dynamicStopWhen), and the only real cap
      // is `deps.maxToolRounds`. But the model has no way to know that,
      // and this text repeats at cadence.
      //
      // Measured (2026-09-09, session e28336959a62, ceiling 10, 74 tool
      // calls): the agent stopped mid-task with a real work list still
      // open and wrote "CÒN LẠI (chưa làm do hết budget)" — "remaining,
      // not done, out of budget". No budget was ever configured, and no
      // event cut the run: `loop_cap_auto` had already auto-answered
      // `continue`. The model was repeating this string back. A
      // reminder said often enough stops being a hint and becomes an
      // instruction, and the code comment above already states the
      // intended philosophy: "done must be the agent's call, not the
      // counter's."
      //
      // So: name it a scope check, say plainly that it does not stop
      // anything, and do not ask the agent to tell the user to run
      // /compact — post-turn compaction already runs on its own, so
      // that line put the agent in the position of announcing someone
      // else's job as a blocker.
      const _useStrong = _justCrossedCeiling || _pastCeilingAtCadence;
      const _scopePart =
        _shouldRemind || _shouldWarn || _justCrossedCeiling
          ? _useStrong
            ? `[scope check — step ${_scopeStep}, past the typical ${_naturalCeiling} for this task shape] This is NOT a limit and nothing will stop you: keep going until the task is actually done. It is a prompt to re-check scope. If the task IS complete, emit the final answer now. If it is not, carry on — prefer the simplest next step, and do not stop or report the task as blocked on account of this message. ${_baseReminder}`
            : _shouldWarn
              ? `[scope check — not a limit] ${_baseReminder}`
              : _baseReminder
          : null;
      const _reminder = _shouldRepeatReminder
        ? _scopePart
          ? `${buildRepetitionReminder(_ceilingSessionId)}\n${_scopePart}`
          : buildRepetitionReminder(_ceilingSessionId)
        : _scopePart!;
      const withReminder = stickyAttach(coalesced, _reminder);
      return withSteers({ messages: withReminder });
    }
    if (coalesced === stripped && stripped === stepMessages) return withSteers({});
    // Self-awareness note: tell the model compaction happened so it
    // knows earlier context was elided and can adjust its behavior.
    // Enhanced per EE anti-mù plan (docs/ee-anti-mu-compaction-plan.md Phase 2): include proactive
    // "task finished?", "compacted yet?", "EE checkpoint" so agent can self-assess and avoid mù
    // even when the top-level summary is not in its immediate focus (sub-agents, long loops).
    const _compactNote =
      compacted !== stripped
        ? (() => {
            // Rec #2: turn the generic "high-value elided? use ee_query"
            // prose into a concrete, actionable manifest of what was just
            // stubbed (id/tool/size) — sourced from the elisions recorded
            // by persistArtifact above — so the rehydrate round-trip is
            // informed, not blind.
            const _m = formatElisionManifest();
            return `[context compacted at step ${sn} — older or low-value tool results rewritten to stubs to fit budget. High-value evidence (file reads, bash, your previous responses) is kept verbatim. ${buildCheckpointReminder(sn)}${_m ? ` ${_m}` : ""}]`;
          })()
        : null;
    if (_compactNote) {
      return withSteers({ messages: stickyAttach(coalesced, _compactNote) });
    }
    return withSteers({ messages: coalesced });
  };
}
