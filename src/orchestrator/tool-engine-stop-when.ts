// Stop conditions of one executeToolEngine streamText call (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): the tool-loop cap's
// `ask` (auto-recover by compaction, model loop decision, user askcard) and the
// dynamic stopWhen (explicit step limit, plan-review allowance, response-tool
// halt, no-progress, dispatch-only end, per-session ceiling). Moved verbatim
// from tool-engine.ts; turn/stream-call locals are read through TurnState /
// StreamCallState. Must not import tool-engine.ts or message-processor.ts.
import type { StopCondition, ToolSet } from "ai";
import { shouldHaltOnResponseTool } from "../pil/index.js";
import { generateTextStreamed } from "../providers/streamed-generate.js";
import { logInteraction } from "../storage/index.js";
import { isBackgroundAutoWakeEnabled } from "../utils/background-jobs.js";
import { isTuiActive, logger } from "../utils/logger.js";
import type { createPlanReviewBudget, PlanReviewBudget } from "../workflow/review-budget.js";
import { hasPendingCouncilConvene } from "./council-request.js";
import { type DispatchStepLike, explicitEndTurnDispatch, isEndTurnAfterDispatchEnabled } from "./dispatch-only-turn.js";
import { createNoProgressGuard } from "./no-progress-guard.js";
import { incSessionStep } from "./scope-ceiling.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { StreamCallState, TurnState } from "./tool-engine-state.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import { shouldAutoRecoverToolLimit } from "./tool-limit-auto-recover.js";
import { createToolLoopCapPredicate, resolveTurnStepLimits, type ToolLoopCapAsk } from "./tool-loop-cap.js";

/** The tool-loop cap's `ask`: decides "continue" or "stop" when the cap trips. */
export function createLoopCapAsk(
  turn: TurnState,
  cx: {
    deps: MessageProcessorDeps;
    provider: ToolEngineArgs["provider"];
    system: ToolEngineArgs["system"];
    signal: ToolEngineArgs["signal"];
    TOOL_LIMIT_AUTO_RECOVER_CAP: number;
    MAX_AGENT_LOOP_DECISIONS: ToolEngineArgs["MAX_AGENT_LOOP_DECISIONS"];
  },
): ToolLoopCapAsk {
  const { deps, provider, system, signal, TOOL_LIMIT_AUTO_RECOVER_CAP, MAX_AGENT_LOOP_DECISIONS } = cx;
  return async (info) => {
    // Auto-recover a "cap" (tool-round ceiling) halt: compact the history and keep
    // going, instead of stopping and telling the user to /compact
    // (prompts.ts). Capped so a runaway turn still terminates;
    // pattern-loop halts are excluded (agent is stuck).
    if (shouldAutoRecoverToolLimit(info, turn.toolLimitAutoRecoverCount, TOOL_LIMIT_AUTO_RECOVER_CAP)) {
      turn.toolLimitAutoRecoverCount++;
      try {
        const _cw = turn.runtime.modelInfo?.contextWindow ?? 0;
        if (_cw > 0) {
          await deps.compactForContext(provider, system, _cw, signal, deps.getCompactionSettings(_cw), false);
          // A compacted round resets context to O(N) input (cheap), so the
          // hard-cap's cost-runaway purpose is served — grant the turn more
          // headroom instead of letting the 1.5× hard ceiling strand a
          // genuinely productive long task. Bounded inside the Agent.
          deps.extendHardCeilingForAutoCompaction?.();
        }
      } catch (err) {
        logger.error("orchestrator", "tool-limit auto-recover compaction failed", {
          message: err instanceof Error ? err.message : String(err),
        });
      }
      const _ar2 = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      _ar2?.emitEvent({
        t: "event",
        kind: "toast",
        level: "info",
        text: `đạt giới hạn bước — đã tự nén ngữ cảnh và tiếp tục (lần ${turn.toolLimitAutoRecoverCount}/${TOOL_LIMIT_AUTO_RECOVER_CAP})`,
      });
      return "continue";
    }

    if (info.kind === "pattern") {
      if (turn.patternLoopInjectCount < 1) {
        turn.patternLoopInjectCount++;
        turn.patternLoopForceHalt = true;
        // Host-built, not persisted: seq null keeps the later seqs on their own messages.
        deps.conversation.append(
          {
            role: "user",
            content: `[System Warning: You have called tool '${info.toolName}' ${info.count} times with similar arguments in this turn. If you are stuck in a loop, please re-evaluate your plan, change your approach, or explain the blocker. Do not repeat the same unsuccessful tool call.]`,
          },
          null,
        );
        return "stop";
      }
    }

    // Query the agent itself to make the decision instead of showing a raw user askcard
    // Active only in headless (batchApi) mode — TUI users expect the CLI to stop and wait.
    if (deps.batchApi && turn.agentLoopDecisionCount < MAX_AGENT_LOOP_DECISIONS) {
      try {
        const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
          | { emitEvent: (e: unknown) => void }
          | undefined;
        _ar?.emitEvent({
          t: "event",
          kind: "toast",
          level: "info",
          text:
            info.kind === "pattern"
              ? `phát hiện lặp tool liên tục — đang hỏi ý kiến agent có muốn tiếp tục không...`
              : `đạt giới hạn số bước (${info.stepNumber} bước) — đang hỏi ý kiến agent có muốn tiếp tục không...`,
        });

        const loopContext =
          info.kind === "pattern"
            ? `You have called the tool '${info.toolName}' repeatedly ${info.count} times in a row with similar inputs. This indicates you might be stuck in a tool loop.`
            : `You have reached the tool execution limit of ${info.stepNumber} steps (cap: ${info.cap}).`;

        const systemPrompt =
          `You are an AI loop-guard assistant. Your task is to evaluate the agent's progress and decide whether they should keep trying to run tools (continue) or stop and present their best answer now (stop).\n` +
          `Choose 'stop' if the agent is stuck in an unproductive loop (e.g. repeated unsuccessful commands, permission errors, file reading loops without making progress), or if they already have enough information to write a final response.\n` +
          `Choose 'continue' only if they are making active progress, are close to a breakthrough, or genuinely need a few more steps to verify their changes.\n\n` +
          `Format your decision EXACTLY as:\n` +
          `<decision>continue</decision> or <decision>stop</decision>\n` +
          `followed by a brief 1-sentence explanation of your decision (in English).`;

        const recentMessages = deps.messages.slice(-10);
        const modelMessages = [
          ...recentMessages,
          {
            role: "user" as const,
            content: `[System Loop Guard Context: ${loopContext}\nBased on the conversation history and recent tool executions, do you need to continue executing tools or should you stop and summarize now?]`,
          },
        ];

        // Stream + collect (NOT generateText): codex/oauth 400s non-stream requests.
        const { text: decisionText } = await generateTextStreamed({
          model: turn.runtime.model,
          system: systemPrompt,
          messages: modelMessages,
          abortSignal: signal,
        });

        const cleanText = decisionText.trim();
        const match = cleanText.match(/<decision>(continue|stop)<\/decision>/i);
        const decision = match ? match[1].toLowerCase() : "stop";

        let reason = cleanText.replace(/<decision>.*?<\/decision>/gs, "").trim();
        // Strip DeepSeek's raw DSML or other XML tool leaks from the toast reason
        reason = reason.replace(/<[^>]+>/g, "").trim();

        _ar?.emitEvent({
          t: "event",
          kind: "toast",
          level: "info",
          text: `Agent quyết định: ${decision === "continue" ? "TIẾP TỤC" : "DỪNG LẠI"} (${reason || "không có lý do"})`,
        });

        turn.agentLoopDecisionCount++;
        if (decision === "continue") {
          return "continue";
        } else {
          return "stop";
        }
      } catch (err) {
        logger.error("orchestrator", "loop auto-decision failed", { error: err });
      }
    }

    return deps.askToolLoopContinue ? await deps.askToolLoopContinue(info) : "stop";
  };
}

/** The streamText `stopWhen` for a non-SAMR-phase-1 call, plus the ceiling's session key. */
export function createDynamicStopWhen(
  turn: TurnState,
  stream: StreamCallState,
  cx: {
    deps: MessageProcessorDeps;
    tools: ToolSet;
    planReviewBudget: PlanReviewBudget;
    _baseDynamicStopWhen: (state: { steps: ReadonlyArray<unknown> }) => Promise<boolean>;
    _noProgress: ((steps: ReadonlyArray<unknown>) => boolean) | null;
    _endTurnAfterDispatch: boolean;
    _stepLimits: ReturnType<typeof resolveTurnStepLimits>;
    _stepCeiling: ToolEngineArgs["_stepCeiling"];
    _naturalCeiling: ToolEngineArgs["_naturalCeiling"];
    _ceilingTaskType: ToolEngineArgs["_ceilingTaskType"];
    _ceilingSize: ToolEngineArgs["_ceilingSize"];
  },
): { _ceilingSessionId: string; dynamicStopWhen: StopCondition<ToolSet> } {
  const {
    deps,
    tools,
    planReviewBudget,
    _baseDynamicStopWhen,
    _noProgress,
    _endTurnAfterDispatch,
    _stepLimits,
    _stepCeiling,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
  } = cx;
  // Phase 4 Plan 04 (4B) — compose per-session ceiling alongside the
  // existing cap + pattern guard. Logical OR: any condition true → halt.
  // Counter is per-SESSION and increments once per stopWhen invocation
  // (i.e. once per finished tool step), persisting across user turns
  // so a wandering 3-turn burst still trips at the matrix limit.
  const _ceilingSessionId = deps.session?.id ?? "no-session";
  // Phase 5 Fix 3 — capture the actual step number when the ceiling
  // trips so the halt toast can report the real value, not the
  // ceiling/ceiling literal that always showed e.g. "5/5" regardless
  // of how many steps the turn actually ran.
  const _ceilingHitAtStep = 0;
  // Phase 5 Fix 5 — matrix ceiling is now a SOFT BOUNDARY, never a
  // hard halt. Phase 4's hard halt was a blunt anti-wandering
  // measure that also blocked legitimate multi-step work: every
  // long task (improve coverage, optimize startup, refactor) ran
  // out of budget mid-flight and required the user to manually
  // type "tiếp tục". Wrong philosophy — "done" must be the agent's
  // call, not the counter's.
  //
  // What replaced the hard halt:
  //  - Scope-reminders (4A path, prepareStep above) inject
  //    "[approaching ceiling]" reminder at floor(ceiling*0.7) and
  //    repeat at K cadence. Past the ceiling, every step gets a
  //    re-anchor so the model is repeatedly nudged toward closure.
  //  - The dynamicStopWhen no longer checks the matrix ceiling at
  //    all. The only halt source is `_baseDynamicStopWhen` which
  //    enforces `deps.maxToolRounds` as the ULTIMATE runaway safety
  //    net (default raised; see CLI default).
  //  - 4R bash repeat detector still catches the dominant wandering
  //    pattern (identical command twice in a row).
  //  - F6 synthesis still ensures any natural stream-end without
  //    text gets a final summary.
  //
  // _ceilingHit and _ceilingHitAtStep are kept for telemetry: a
  // crossing event is logged for forensics, but no action is taken.
  const dynamicStopWhen = (async (state: { steps: ReadonlyArray<unknown> }) => {
    if (turn.remainingMainSteps === 0) return true;
    // A native plan-review allowance is a host resource limit, not a
    // model-overridable pattern hint. End tool execution and let the
    // existing tool-free finalization report the unresolved review.
    if (planReviewBudget.stopRequested) return true;
    // F3b — HARD cap: absolute non-bumpable ceiling per user turn.
    // Fires AFTER the soft cap (maxToolRounds) has been bumped by the
    // user. Prevents runaway sessions (session 526a83cf22df: 16 LLM
    // calls for a single user message, 2.44M total input tokens).
    if (state.steps.length > _stepLimits.hardCap) {
      stream._hardCapHit = true;
      return true;
    }
    // `/ideal` only (hardCap is Infinity there): end a loop that is going
    // nowhere — consecutive steps that only repeat earlier calls with the
    // same results.
    if (_noProgress?.(state.steps)) {
      stream._noProgressHit = true;
      return true;
    }
    // convene_council fast-path: if the model queued a council convening
    // during this step, STOP now so the outer loop runs the council and
    // splices the synthesis BEFORE the model consumes the placeholder
    // tool_result. This is a fast-path only — the authoritative
    // consumption is the outer-loop check after the stream drains (a
    // phase-1 SAMR step ends on stepCountIs(1) and never reaches here).
    if (hasPendingCouncilConvene()) return true;
    // Terminal response tool: a `respond_*` call IS the model's final
    // structured answer (its `execute` is identity — the payload lives
    // in the tool-call args). `shouldHaltOnResponseTool` decides if the
    // emission is terminal vs a premature "blind" announce:
    //  - response tool AFTER real tool work (read/grep/bash) → terminal,
    //    halt now (kills d95113d3be09 seq=27: 7 reads → 87× respond loop
    //    at call #1, no extra round-trip for the common case).
    //  - a single blind response (no prior investigation) → do NOT halt;
    //    give the model the step it announced it would use to read code
    //    (session e4a9d97a90: lone blind respond_general was force-stopped
    //    by the old halt-on-first rule and the agent never investigated).
    //  - a 2nd blind response with still no real work → narration loop,
    //    halt. In-step spam (80× in one generation) is bounded separately
    //    by RESPONSE_TOOL_SPAM_CAP — stopWhen only runs BETWEEN steps.
    // Read from `state.steps` (the SDK's own per-step record) rather than
    // the for-await consumer's `responseToolCalled` flag — stopWhen runs
    // between steps and may evaluate before our consumer processed the
    // tool-result part, so the flag would race.
    const _steps = state.steps as ReadonlyArray<{ toolCalls?: ReadonlyArray<{ toolName?: string }> }>;
    if (shouldHaltOnResponseTool(_steps)) return true;
    // S1b (R30) — the model marked its background dispatch as the last
    // action of the turn (endTurn:true) and the step only launched
    // workers: their results wake the agent, so no closing call.
    if (_endTurnAfterDispatch) {
      const endTurn = explicitEndTurnDispatch(state.steps.at(-1) as DispatchStepLike | undefined);
      if (endTurn) {
        stream._dispatchEndTurn = endTurn;
        return true;
      }
    }
    const base = await _baseDynamicStopWhen(state);
    if (base) return true;
    const next = incSessionStep(_ceilingSessionId);
    // Telemetry-only: record the first time the counter crosses
    // the matrix ceiling, so post-hoc queries can correlate the
    // ceiling crossing with task completion outcomes. No halt.
    if (next === _stepCeiling) {
      try {
        if (deps.session?.id) {
          logInteraction(deps.session.id, "f6_synthesis", {
            data: {
              outcome: "ceiling_crossed_softly",
              stepAtCrossing: next,
              naturalCeiling: _naturalCeiling,
              taskType: _ceilingTaskType,
              size: _ceilingSize,
              hardCapMaxToolRounds: deps.maxToolRounds,
            },
          });
        }
      } catch (err) {
        // Intentional ignore: telemetry must never break the turn; logged at debug.
        logTelemetryFailure("f6_synthesis", err);
      }
    }
    return false;
  }) as unknown as StopCondition<typeof tools>;
  return { _ceilingSessionId, dynamicStopWhen };
}

/**
 * The attempt's stop policy (attempt split, docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md):
 * step limits, the no-progress guard, end-turn-after-dispatch and the dynamic stopWhen over
 * the tool-loop cap. Moved verbatim from runStreamAttempt.
 */
export function buildAttemptStopPolicy(
  turn: TurnState,
  stream: StreamCallState,
  cx: {
    deps: MessageProcessorDeps;
    provider: ToolEngineArgs["provider"];
    system: ToolEngineArgs["system"];
    signal: ToolEngineArgs["signal"];
    tools: ToolSet;
    planReviewBudget: ReturnType<typeof createPlanReviewBudget>;
    TOOL_LIMIT_AUTO_RECOVER_CAP: number;
    MAX_AGENT_LOOP_DECISIONS: ToolEngineArgs["MAX_AGENT_LOOP_DECISIONS"];
    _stepCeiling: ToolEngineArgs["_stepCeiling"];
    _naturalCeiling: ToolEngineArgs["_naturalCeiling"];
    _ceilingTaskType: ToolEngineArgs["_ceilingTaskType"];
    _ceilingSize: ToolEngineArgs["_ceilingSize"];
  },
) {
  const {
    deps,
    provider,
    system,
    signal,
    tools,
    planReviewBudget,
    TOOL_LIMIT_AUTO_RECOVER_CAP,
    MAX_AGENT_LOOP_DECISIONS,
    _stepCeiling,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
  } = cx;
  // Closure-mutable cap for the tool-loop askcard rescue.
  // Phase 1 (SAMR) skips the dynamic cap (it's a single-step path).
  // Algorithm extracted to ./tool-loop-cap.ts so it can be unit-tested.
  // Normal chat: soft cap `maxToolRounds` + hard cap `hardMaxToolRounds`.
  // Inside an `/ideal` run both are Infinity (user decision: no limits) and
  // the turn instead stops when N consecutive steps only repeat calls this
  // loop already made with the same result (no-progress-guard.ts).
  const _stepLimits = resolveTurnStepLimits({
    maxToolRounds: Math.max(1, deps.maxToolRounds - turn.emptyFinalSpentSteps),
    hardMaxToolRounds: Math.max(1, deps.hardMaxToolRounds - turn.emptyFinalSpentSteps),
  });
  const _noProgress = _stepLimits.stopOnNoProgress ? createNoProgressGuard() : null;
  const _endTurnAfterDispatch =
    deps.executionRole === "orchestrator" &&
    deps.hasWakePoll === true &&
    isEndTurnAfterDispatchEnabled() &&
    isBackgroundAutoWakeEnabled() &&
    isTuiActive();
  const _baseDynamicStopWhen = createToolLoopCapPredicate({
    initialCap: _stepLimits.softCap,
    ask: createLoopCapAsk(turn, {
      deps,
      provider,
      system,
      signal,
      TOOL_LIMIT_AUTO_RECOVER_CAP,
      MAX_AGENT_LOOP_DECISIONS,
    }),
    // Phase 5 BUG-H — thread the resolved natural ceiling down so the
    // pattern askcard can pick a context-aware default action (continue
    // early in the run, stop once we're past 50% of the natural budget).
    naturalCeiling: _naturalCeiling,
  });
  const { _ceilingSessionId, dynamicStopWhen } = createDynamicStopWhen(turn, stream, {
    deps,
    tools,
    planReviewBudget,
    _baseDynamicStopWhen,
    _noProgress,
    _endTurnAfterDispatch,
    _stepLimits,
    _stepCeiling,
    _naturalCeiling,
    _ceilingTaskType,
    _ceilingSize,
  });
  return { _stepLimits, _ceilingSessionId, dynamicStopWhen };
}
