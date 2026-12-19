// One job: hand a drained stream step to what must run before the answer is finalized — a
// queued council convene (or its loop guard), the SAMR phase-2 restart, the buffered
// structured answer — or end an aborted turn.
//
// Split out of tool-engine-finalize.ts (docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md);
// the body moved verbatim. runStreamAttempt (tool-engine-attempt.ts) runs it first after the drain.
// Must not import tool-engine.ts or message-processor.ts.

import type { ModelMessage } from "ai";
import { normalizeStructuredResponseTaskType } from "../pil/index.js";
import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { consumeCouncilConvene, hasPendingCouncilConvene, peekCouncilConveneToolCallId } from "./council-request.js";
import { runConveneCouncil, spliceConveneToolResult } from "./tool-engine-council.js";
import type { DrainOutcome, FinalizeContext } from "./tool-engine-finalize.js";
import type { AttemptState, StreamCallState, TurnState } from "./tool-engine-state.js";
import { logTelemetryFailure } from "./tool-engine-support.js";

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
      if (!conveneResponse) {
        // No drained messages to run the council for: drop the request. Left queued it
        // leaks into later turns, where dynamicStopWhen ends every first step.
        consumeCouncilConvene();
        logger.warn("orchestrator", "convene: discarded — the step's response could not be read", {
          toolCallId: pendingId,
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
          // response.messages holds only this call's messages (ai@6), never the prompt history.
          for (const msg of guardSpliced) deps.conversation.append(msg as ModelMessage, null);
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
        // `spliced` is response.messages — only this call's messages in ai@6 —
        // so all of it is new; slicing by the history length dropped the call.
        for (const msg of spliced) deps.conversation.append(msg as ModelMessage, null);
        return { kind: "restart" }; // re-enter the loop with the spliced history
      }
    }
  }

  // ─── SAMR Phase 1 → Phase 2 transition ─────────────────────────
  // Phase 1 (premium model) produced tool calls in its one step
  // (stopWhen: stepCountIs(1)); the SDK ran them inside that step, so
  // response.messages holds the assistant tool-calls AND their results.
  // Graft both and restart the loop with the fast execution model —
  // streamText does not execute a dangling tool-call from its input, it
  // throws AI_MissingToolResultsError.
  //
  // EXCEPT when Phase 1 emitted a response tool: a `respond_*` call IS
  // the terminal structured answer (identity execute), not work to hand
  // to Phase 2. Transitioning here would skip the structured_response
  // yield below — the answer never reaches the TUI. Fall through instead
  // so the buffered answer is yielded + persisted on this turn.
  if (
    turn.stepRouterPhase === "phase1" &&
    attempt.phase1HadToolCalls &&
    !stream.responseToolCalled &&
    turn.remainingMainSteps > 0
  ) {
    try {
      const phase1Response = await result.response;
      // response.messages holds only this call's messages (ai@6): all of them are new.
      for (const msg of phase1Response.messages) deps.conversation.append(msg, null);
    } catch (err) {
      // Fall through to phase 2 without the graft, but say why the phase-1 work is missing.
      logger.warn("orchestrator", "SAMR: failed to read the phase-1 response; phase 2 starts without it", {
        error: (err as Error)?.message,
      });
    }
    turn.stepRouterPhase = "phase2";
    return { kind: "restart" }; // Re-enter while loop with Phase 2 (fast) model
  }

  // Surface the single most-complete response-tool answer buffered
  // during the stream (see _pendingStructuredResponse). Yielding here —
  // once, after the stream drained and after the Phase 1 transition —
  // collapses any duplicate response-tool emissions in the turn into a
  // single structured_response block for the UI.
  // Set once the answer row is written, so the abort path below does not write it again.
  let structuredAnswerPersisted = false;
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
        structuredAnswerPersisted = true;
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
    // Only when the block above did not write it (no session, or its write threw).
    if (attempt._pendingStructuredResponse && !structuredAnswerPersisted) {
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
