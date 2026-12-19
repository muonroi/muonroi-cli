// Recovery paths of one executeToolEngine stream attempt (phase-2 split,
// docs/superpowers/plans/2026-12-19-tool-engine-phase2.md): the `error` and `abort`
// stream parts (transient retry, completed-step continuation, stall re-prompt,
// stall rescue). Case bodies moved verbatim: `break` -> `return { kind: "next" }`,
// `return` -> `return { kind: "end" }`, `continue streamAttempt` ->
// `return { kind: "restart" }`; the for-await loop in tool-engine.ts still owns the
// `continue streamAttempt`.
// Must not import tool-engine.ts or message-processor.ts.
import type { ModelMessage } from "ai";
import { scrubImagePayloadsInMessages } from "../providers/mcp-vision-bridge.js";
import { noteProviderRateLimited } from "../providers/rate-ledger.js";
import {
  beginProviderBackoff,
  endProviderBackoff,
  isRateLimitError,
  isRateLimitRetryExhausted,
  rateLimitBackoffMs,
  retryAfterMsFromError,
} from "../providers/rate-limit-backoff.js";
import { logInteraction, markMessageErrored } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { humanizeApiError, isAuthenticationError, summarizeApiErrorForLog } from "./error-utils";
import { buildInterruptedTurnNote } from "./interrupted-turn.js";
import { sanitizeModelMessages } from "./reasoning";
import { classifyStreamError } from "./retry-classifier.js";
import { forcedFinalize } from "./scope-ceiling.js";
import { attemptStallRescue } from "./stall-rescue.js";
import { shouldContinueAfterMidLoopStall, stallRepromptBackoffMs } from "./stall-watchdog.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import type { PartOutcome, StreamPart, StreamPartContext } from "./tool-engine-stream-parts.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import { notifyObserver } from "./tool-utils";

/** Stream part "error": an error part: transient retry, completed-step continuation, or surface. */
export async function* handleErrorPart(
  part: StreamPart<"error">,
  turn: TurnState,
  attempt: AttemptState,
  _stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const { deps, signal, observer, result, MAX_STREAM_RETRIES, maxStallRetries, userWriteAheadSeq } = cx;
  // F6b: a TRANSIENT error delivered as a stream PART (e.g. a provider
  // 5xx / dropped socket surfaced mid-loop after a tool step) otherwise
  // BYPASSES the thrown-error transient-retry path below — the turn would
  // surface the error and stop instead of retrying a flaky transient
  // (observed live: SiliconFlow 500 error-part ended a multi-step turn).
  // Route it through the SAME bounded budget (shared streamRetryCount /
  // MAX_STREAM_RETRIES) and the same no-content guard, so an error-part
  // and a thrown error behave identically. (A 2026-06-20 council debate
  // independently endorsed bounded auto-retry for exactly this case.)
  {
    const { transient: _partTransient } = classifyStreamError(part.error);
    if (
      _partTransient &&
      !attempt.assistantText.trim() &&
      turn.streamRetryCount < MAX_STREAM_RETRIES &&
      !signal.aborted &&
      !turn.stallTriggered
    ) {
      turn.streamRetryCount++;
      // Exponential backoff: 500 → 8000 ms with ±25% jitter (mirrors the
      // thrown-error path).
      const baseMs = 500;
      const expMs = Math.min(baseMs * 4 ** (turn.streamRetryCount - 1), 8_000);
      const spread = expMs * 0.25;
      let nextDelayMs = Math.round(expMs + (Math.random() * 2 - 1) * spread);
      // A rate limit delivered as an error PART (the request was
      // accepted, then refused in-stream) never reaches the gate's
      // 429 retry, which only sees rejected requests. An 8 s ceiling
      // cannot outlast a per-minute window, so wait on the rate-limit
      // schedule and publish the shared cooldown — the background
      // agents on the same account then hold too.
      const _rateLimited = isRateLimitError(part.error) && !isRateLimitRetryExhausted(part.error);
      if (_rateLimited) {
        const _proposal = {
          proposedMs: rateLimitBackoffMs(turn.streamRetryCount),
          hintMs: retryAfterMsFromError(part.error),
        };
        const _provider = turn.runtime.modelInfo?.provider;
        nextDelayMs = _provider
          ? await noteProviderRateLimited(_provider, _proposal)
          : (_proposal.hintMs ?? _proposal.proposedMs);
      }
      const errName = part.error instanceof Error ? part.error.name : "Error";
      const errMsg = part.error instanceof Error ? part.error.message : String(part.error);
      try {
        const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
          | { emitEvent: (e: unknown) => void }
          | undefined;
        _ar?.emitEvent({
          t: "event",
          kind: "stream-retry",
          attempt: turn.streamRetryCount,
          maxAttempts: MAX_STREAM_RETRIES + 1,
          errorName: errName,
          errorMessage: errMsg,
          nextDelayMs,
        });
      } catch (err) {
        // Intentional ignore: telemetry must never break the turn; logged at debug.
        logTelemetryFailure("stream_retry", err);
      }
      try {
        if (deps.session) {
          logInteraction(deps.session.id, "stream_retry", {
            data: {
              attempt: turn.streamRetryCount,
              maxAttempts: MAX_STREAM_RETRIES + 1,
              errorName: errName,
              errorMessage: errMsg.slice(0, 200),
              nextDelayMs,
              source: "error-part",
            },
          });
        }
      } catch (logErr) {
        console.error(`[message-processor] error-part retry log failed: ${(logErr as Error)?.message}`);
      }
      // An announced rate-limit wait is not a stall: keep the
      // watchdogs from firing on it (same counter the gate uses).
      if (_rateLimited) beginProviderBackoff();
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, nextDelayMs));
      } finally {
        if (_rateLimited) endProviderBackoff();
      }
      if (!signal.aborted) {
        return { kind: "restart" };
      }
    }
  }
  // F6b-2: a TRANSIENT error-part that arrives AFTER content/tool steps
  // (F6b's no-content guard above skipped it — assistantText/tools already
  // flowed). Try to graft the COMPLETED steps onto history and re-issue, so
  // a flaky 5xx after a tool step RESUMES instead of ending the turn (the
  // observed Cycle-1 "fail liên tục" case: read big file → finish-step → 500).
  // SAFE by construction: if result.response can't yield the completed steps
  // (it rejects on a hard stream error), _appended stays 0 and we fall through
  // to surface the error — identical to prior behavior. No tool re-run: the
  // completed steps are grafted onto history, not replayed. Shares the
  // mid-loop recovery budget (midLoopStallRetryCount / maxStallRetries).
  {
    const { transient: _contTransient } = classifyStreamError(part.error);
    if (_contTransient && turn.midLoopStallRetryCount < maxStallRetries && !signal.aborted && !turn.stallTriggered) {
      let _appended = 0;
      try {
        const _resp = (
          attempt.completedStepMessages.length
            ? { messages: attempt.completedStepMessages }
            : await Promise.race([
                result.response,
                new Promise((_r, rej) => setTimeout(() => rej(new Error("response-timeout")), 3_000)),
              ])
        ) as { messages: ModelMessage[] };
        const _gen = sanitizeModelMessages(scrubImagePayloadsInMessages(_resp.messages)) as ModelMessage[];
        for (const _m of _gen) {
          // Grafted, not persisted (persisting grafts: backlog): seq null keeps alignment.
          deps.conversation.append(_m, null);
          _appended++;
        }
      } catch (respErr) {
        console.error(
          `[message-processor] error-part continuation: completed steps unavailable: ${(respErr as Error)?.message}`,
        );
      }
      if (_appended > 0) {
        turn.midLoopStallRetryCount++;
        const _contBackoff = stallRepromptBackoffMs(turn.midLoopStallRetryCount);
        const _errName = part.error instanceof Error ? part.error.name : "Error";
        const _errMsg = part.error instanceof Error ? part.error.message : String(part.error);
        try {
          const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          _ar?.emitEvent({
            t: "event",
            kind: "stream-retry",
            attempt: turn.midLoopStallRetryCount,
            maxAttempts: maxStallRetries + 1,
            errorName: _errName,
            errorMessage: "transient error-part after tool step — resuming from completed steps",
            nextDelayMs: _contBackoff,
          });
          _ar?.emitEvent({
            t: "event",
            kind: "toast",
            level: "warning",
            text: `Transient error mid-task — resuming (attempt ${turn.midLoopStallRetryCount}/${maxStallRetries})…`,
          });
        } catch (err) {
          // Intentional ignore: telemetry must never break the turn; logged at debug.
          logTelemetryFailure("toast", err);
        }
        try {
          if (deps.session) {
            logInteraction(deps.session.id, "stream_retry", {
              data: {
                attempt: turn.midLoopStallRetryCount,
                maxAttempts: maxStallRetries + 1,
                errorName: _errName,
                errorMessage: `${_errMsg.slice(0, 160)} — resumed from completed steps`,
                appendedMessages: _appended,
                nextDelayMs: _contBackoff,
                source: "error-part-continuation",
              },
            });
          }
        } catch (logErr) {
          console.error(`[message-processor] error-part continuation log failed: ${(logErr as Error)?.message}`);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, _contBackoff));
        if (!signal.aborted) {
          return { kind: "restart" };
        }
      }
    }
  }
  const authError = isAuthenticationError(part.error);
  const friendly = humanizeApiError(part.error, {
    modelId: turn.runtime.modelId,
    providerId: turn.runtime.modelInfo?.provider,
  });
  const forensics = summarizeApiErrorForLog(part.error);
  notifyObserver(observer?.onError, {
    message: friendly,
    timestamp: Date.now(),
  });
  // Interaction log: error + forensics envelope so opaque
  // provider 4xx ("parameter is invalid" / unknown 400s) leave
  // an actionable wire-level trace without needing a repro.
  try {
    if (deps.session) {
      logInteraction(deps.session.id, "error", {
        eventSubtype: authError ? "auth" : "api",
        data: {
          message: friendly.slice(0, 200),
          ...(forensics ? { forensics } : {}),
        },
      });
    }
  } catch (logErr) {
    console.error(`[message-processor] interaction-log error failed: ${(logErr as Error)?.message}`);
  }
  // Flip the write-ahead user row off `pending`, the same way the
  // THROWN-error path does (see the `markMessageErrored` call in this
  // function's outer catch). Without it an error delivered as a stream
  // PART left the row `pending` forever — indistinguishable in
  // forensics from "stream still in flight" (session 1096fc59144c).
  // Safe to do here rather than at end-of-turn: `appendMessages`
  // upserts `status='completed'`, so if a later step still salvages
  // text for this turn the row is corrected on the way out.
  if (deps.session && userWriteAheadSeq != null && !attempt.assistantText.trim()) {
    try {
      markMessageErrored(deps.session.id, userWriteAheadSeq);
    } catch (markErr) {
      console.error(`[message-processor] mark-errored failed: ${(markErr as Error)?.message}`);
    }
  }
  yield {
    type: "error",
    content: friendly,
    isAuthError: authError,
  };
  return { kind: "next" };
}

/** Stream part "abort": an abort part: stall re-prompt, mid-loop continuation, stall rescue, or [Cancelled]. */
export async function* handleAbortPart(
  _part: StreamPart<"abort">,
  turn: TurnState,
  attempt: AttemptState,
  _stream: StreamCallState,
  cx: StreamPartContext,
): AsyncGenerator<StreamChunk, PartOutcome, unknown> {
  const {
    deps,
    signal,
    observer,
    stall,
    userModelMessage,
    result,
    maxStallRetries,
    planStallReprompt,
    _topMessagesForCall,
    systemForModel,
    providerOpts,
  } = cx;
  // A stall-watchdog abort arrives here as an "abort" stream part
  // (the SDK surfaces it as a part, not a throw). Distinguish it
  // from a genuine user cancel — which is caught at the top of the
  // loop via `signal.aborted` — and surface it as a visible error
  // instead of a benign "[Cancelled]" so a hung provider no longer
  // looks like a silent freeze.
  if (turn.stallTriggered) {
    // Time-to-first-byte stall (no real chunk this attempt): the
    // socket wedged before any output — re-issue the SAME request
    // rather than giving up. Bounded by maxStallRetries; never
    // fires once tools ran or text flowed (planStallReprompt gate).
    const _stallBackoff = planStallReprompt();
    if (_stallBackoff != null) {
      stall.dispose();
      await new Promise<void>((r) => setTimeout(r, _stallBackoff));
      if (!signal.aborted) {
        turn.stallTriggered = false;
        return { kind: "restart" };
      }
    }
    // Mid-loop dead-socket CONTINUATION (distinct from the TTFB
    // re-prompt above): the watchdog fired AFTER earlier steps ran
    // (chunksThisAttempt > 0) but the in-flight step produced zero
    // bytes (chunksThisStep === 0) — a single wedged inter-step
    // socket (xai/grok-build-0.1 mid-investigation, session
    // 247a0cea2eac), not a down backend. The TTFB re-prompt can't
    // recover this (its zero-chunks gate refuses, since restarting
    // the whole request would re-run the tools that already ran).
    // Instead, append the COMPLETED steps' generated messages
    // (assistant tool-calls + their tool-results) to history and
    // re-issue streamText: with the results already in context, no
    // tool re-runs and no text duplicates, so this is safe even for
    // write/commit tools. Falls through to the rescue path if the
    // completed steps can't be recovered.
    if (
      shouldContinueAfterMidLoopStall({
        stallTriggered: turn.stallTriggered,
        chunksThisAttempt: attempt.chunksThisAttempt,
        chunksThisStep: attempt.chunksThisStep,
        retryCount: turn.midLoopStallRetryCount,
        maxRetries: maxStallRetries,
        aborted: signal.aborted,
      })
    ) {
      let _appended = 0;
      try {
        // result.response settles fast here (the stream was already
        // aborted via stall.signal). Race a short timeout so a
        // doubly-wedged provider can't re-hang the recovery itself.
        const _resp = (
          attempt.completedStepMessages.length
            ? { messages: attempt.completedStepMessages }
            : await Promise.race([
                result.response,
                new Promise((_r, rej) => setTimeout(() => rej(new Error("response-timeout")), 3_000)),
              ])
        ) as { messages: ModelMessage[] };
        const _gen = sanitizeModelMessages(scrubImagePayloadsInMessages(_resp.messages)) as ModelMessage[];
        for (const _m of _gen) {
          // Grafted, not persisted (persisting grafts: backlog): seq null keeps alignment.
          deps.conversation.append(_m, null);
          _appended++;
        }
      } catch (respErr) {
        console.error(
          `[message-processor] mid-loop stall continuation: completed steps unavailable: ${(respErr as Error)?.message}`,
        );
      }
      // A re-issue with zero preserved steps would restart from the
      // original prompt and re-run every tool — only continue when
      // the completed steps were actually grafted onto history.
      if (_appended > 0) {
        turn.midLoopStallRetryCount++;
        const _midBackoff = stallRepromptBackoffMs(turn.midLoopStallRetryCount);
        try {
          const _ar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          _ar?.emitEvent({
            t: "event",
            kind: "stream-retry",
            attempt: turn.midLoopStallRetryCount,
            maxAttempts: maxStallRetries + 1,
            errorName: "TimeoutError",
            errorMessage: "provider-stall (mid-loop) — resuming from completed steps",
            nextDelayMs: _midBackoff,
          });
          _ar?.emitEvent({
            t: "event",
            kind: "toast",
            level: "warning",
            text: `Model stalled mid-task — resuming (attempt ${turn.midLoopStallRetryCount}/${maxStallRetries})…`,
          });
        } catch (emitErr) {
          console.error(`[message-processor] mid-loop continuation telemetry failed: ${(emitErr as Error)?.message}`);
        }
        try {
          if (deps.session) {
            logInteraction(deps.session.id, "stream_retry", {
              data: {
                attempt: turn.midLoopStallRetryCount,
                maxAttempts: maxStallRetries + 1,
                errorName: "provider-stall-midloop",
                errorMessage: "no byte on inter-step request — resumed from completed steps",
                appendedMessages: _appended,
                nextDelayMs: _midBackoff,
              },
            });
          }
        } catch (logErr) {
          console.error(`[message-processor] mid-loop continuation log failed: ${(logErr as Error)?.message}`);
        }
        stall.dispose();
        await new Promise<void>((r) => setTimeout(r, _midBackoff));
        if (!signal.aborted) {
          turn.stallTriggered = false;
          return { kind: "restart" };
        }
      }
    }
    stall.dispose();
    // A response tool already produced the terminal structured
    // answer (buffered from its call args) before the provider
    // stalled on a LATER step. Surface it and finish cleanly —
    // never bury the model's actual answer behind a "not
    // responding" error. Root cause of the "respond_* indicator
    // shows but no answer block renders" report: this stall-abort
    // path returned before the post-loop structured_response yield,
    // dropping the captured answer. A response tool is terminal,
    // so there is nothing to rescue — just emit what we have.
    if (attempt._pendingStructuredResponse) {
      if (!attempt.streamOk) {
        try {
          const _d = attempt._pendingStructuredResponse.data as { response?: unknown };
          const _ans =
            typeof _d.response === "string" ? _d.response : JSON.stringify(attempt._pendingStructuredResponse.data);
          deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _ans } as ModelMessage]);
          attempt.streamOk = true;
        } catch (persistErr) {
          console.error(`[message-processor] stall+response-tool persist failed: ${(persistErr as Error)?.message}`);
        }
      }
      yield {
        type: "structured_response" as StreamChunk["type"],
        structuredResponse: attempt._pendingStructuredResponse,
      };
      yield { type: "done" };
      return { kind: "end" };
    }
    // Best-effort answer rescue: a turn that already ran tools but
    // stalled before the final synthesis would otherwise return
    // ONLY "Model not responding", discarding all that work (live
    // obs 2026-06-04, deepseek session 734e65cffdf6: 67 tool calls
    // → user got nothing). Make ONE guarded forced-finalize call
    // over the gathered tool outputs. forcedFinalize has its own
    // stall timeout, so a still-dead provider just falls through.
    let _rescued: string | null = null;
    if (attempt.turnToolResults.length > 0 && !attempt.toolActivityExpired && turn.remainingMainSteps > 0) {
      try {
        const _userText =
          typeof userModelMessage?.content === "string"
            ? userModelMessage.content
            : JSON.stringify(userModelMessage?.content ?? "");
        _rescued = await attemptStallRescue({
          baseMessages: _topMessagesForCall as unknown[],
          userText: _userText.slice(0, 4000),
          toolResults: attempt.turnToolResults,
          system: typeof systemForModel === "string" ? systemForModel : undefined,
          finalize: (a) => {
            turn.remainingMainSteps--;
            return forcedFinalize({
              model: turn.runtime.model,
              messages: a.messages,
              system: a.system,
              providerOptions: providerOpts,
            });
          },
        });
      } catch {
        _rescued = null;
      }
      try {
        if (deps.session) {
          logInteraction(deps.session.id, "stall_rescue", {
            data: {
              outcome: _rescued ? "rescued" : "no_text",
              toolResultCount: attempt.turnToolResults.length,
              chars: _rescued?.length ?? 0,
            },
          });
        }
      } catch (err) {
        // Intentional ignore: telemetry must never break the turn; logged at debug.
        logTelemetryFailure("stall_rescue", err);
      }
    }
    if (_rescued) {
      attempt.assistantText += (attempt.assistantText ? "\n\n" : "") + _rescued;
      yield { type: "content", content: _rescued };
    }
    // Persist a record of the interrupted turn BEFORE returning so
    // the next turn is not amnesiac. Previously this returned with
    // nothing persisted → the next turn saw "no previous turn" and
    // redid the work, orphaning any edits the stalled turn applied
    // (live obs 2026-06-04, deepseek-v4-flash). When rescued, the
    // note now carries the synthesized answer too (assistantText).
    // Best-effort: never let persistence failure block surfacing.
    if (!attempt.streamOk) {
      try {
        const _stallNote = buildInterruptedTurnNote(
          attempt.assistantText,
          attempt.activeToolCalls.map((c) => c.function.name),
        );
        deps.appendCompletedTurn(userModelMessage, [{ role: "assistant", content: _stallNote } as ModelMessage]);
        attempt.streamOk = true;
      } catch {
        /* best-effort — surface the stall regardless */
      }
    }
    if (_rescued) {
      // Recovered a best-effort answer from partial data — surface
      // a soft notice instead of the scary "not responding" error.
      yield {
        type: "content",
        content:
          "\n\n[Note: the model connection stalled; the answer above is a best-effort synthesis " +
          "from the tool results gathered before the stall and may be incomplete.]",
      };
      yield { type: "done" };
      return { kind: "end" };
    }
    notifyObserver(observer?.onError, { message: attempt.stallErrorMessage, timestamp: Date.now() });
    yield { type: "error", content: attempt.stallErrorMessage, isAuthError: false };
    yield { type: "done" };
    return { kind: "end" };
  }
  yield { type: "content", content: "\n\n[Cancelled]" };
  return { kind: "next" };
}
