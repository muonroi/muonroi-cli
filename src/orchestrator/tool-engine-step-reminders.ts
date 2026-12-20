// Pick the one reminder a top-level prepareStep carries after compaction (attempt split,
// docs/superpowers/plans/2026-12-20-tool-engine-attempt-split.md): the pre-compaction
// warning, the read-only batching reminder, the scope / soft-warn / ceiling-crossing /
// repetition reminder, else the compaction note or the plain (coalesced) history. Each
// stage returns the step's messages or `undefined` to let the next stage decide; the
// driver runs them in this order and seals the first answer. The one-shot predicates
// (soft warn, ceiling crossing, repetition) MARK THEMSELVES FIRED when called, so they
// run only when no earlier stage answered, in the original order. Moved verbatim from
// tool-engine-prepare-step.ts. Must not import tool-engine.ts or message-processor.ts.
import { buildRepetitionReminder, shouldInjectRepetitionReminder } from "./repetition-detector.js";
import {
  buildCheckpointReminder,
  buildScopeReminder,
  type ComplexitySize,
  cadenceForSize,
  shouldInjectCeilingCrossing,
  shouldInjectReminder,
  shouldInjectSoftWarn,
  shouldPreWarnCompaction,
} from "./scope-reminder.js";
import { formatElisionManifest } from "./session-experience.js";
import { cumulativeMessageChars } from "./subagent-compactor.js";
import type { MessageProcessorDeps, ToolEngineArgs } from "./tool-engine-deps.js";
import type { StepCx } from "./tool-engine-state.js";
import type { StepResult } from "./tool-engine-step-seal.js";

/** Values of the enclosing stream call the reminder stages read. */
export interface StepReminderContext {
  deps: MessageProcessorDeps;
  userMessage: ToolEngineArgs["userMessage"];
  _stepCeiling: ToolEngineArgs["_stepCeiling"];
  _naturalCeiling: ToolEngineArgs["_naturalCeiling"];
  _ceilingTaskType: ToolEngineArgs["_ceilingTaskType"];
  _ceilingSize: ToolEngineArgs["_ceilingSize"];
  _ceilingSessionId: string;
  READ_ONLY_TOOLS: Set<string>;
  topLevelCompactThreshold: number;
  topLevelCompactKeepLast: number;
}

/** Pre-compaction warning: over the warning line on a step that did not compact. */
export function preWarn(s: StepCx, cx: StepReminderContext): StepResult | undefined {
  const { topLevelCompactThreshold, topLevelCompactKeepLast } = cx;
  const { sn, stripped, stickyAttach, envelopeChars, coalesced } = s;
  // Pre-compaction visibility: give the agent one step of notice
  // before B4 actually rewrites history into stubs. This is the
  // advance warning that was missing — agent can now decide to
  // summarize, finish, or request preservation. Fires when we did
  // NOT compact this step (compacted === stripped, restored by the
  const _preWarnChars = cumulativeMessageChars(stripped) + envelopeChars;
  if (coalesced === stripped && shouldPreWarnCompaction(_preWarnChars, topLevelCompactThreshold)) {
    const _cp = buildCheckpointReminder(sn);
    const _pre = `[pre-compaction warning at step ${sn} — next step(s) will likely rewrite older tool results to stubs (threshold ${topLevelCompactThreshold}, keepLast=${topLevelCompactKeepLast}). ${_cp} Keep working toward the goal: the host compacts and continues by itself, and the compact tool sheds old history now if useful.]`;
    return { messages: stickyAttach(stripped, _pre) };
  }
  return undefined;
}

/** Read-only batching reminder when the previous step made <= 2 read-only calls. */
export function batchingReminder(s: StepCx, cx: StepReminderContext): StepResult | undefined {
  const { deps, READ_ONLY_TOOLS } = cx;
  const { sn, stepMessages, stickyAttach, coalesced } = s;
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
        return { messages: stickyAttach(coalesced, _b) };
      }
    }
  }
  return undefined;
}

/** Scope cadence / soft warn / ceiling crossing / self-repetition reminder. */
export function scopeReminder(s: StepCx, cx: StepReminderContext): StepResult | undefined {
  const { deps, userMessage, _stepCeiling, _naturalCeiling, _ceilingTaskType, _ceilingSize, _ceilingSessionId } = cx;
  const { sn, stickyAttach, coalesced } = s;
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
    return { messages: withReminder };
  }
  return undefined;
}

/** Unchanged step (`{}`), the compaction note, or the coalesced history. */
export function compactNoteOrPlain(s: StepCx): StepResult {
  const { sn, stepMessages, stripped, stickyAttach, compacted, coalesced } = s;
  if (coalesced === stripped && stripped === stepMessages) return {};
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
    return { messages: stickyAttach(coalesced, _compactNote) };
  }
  return { messages: coalesced };
}
