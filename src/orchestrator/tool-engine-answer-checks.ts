// One job: audit the final answer without rewriting it — grounding of counts and file:line
// refs, test/build claims against recorded runs, "done" claims against open work — and add
// the advisory footnote / footers with their events, toasts and logs.
//
// Split out of tool-engine-finalize.ts (docs/superpowers/plans/2026-12-19-tool-engine-finalize-split.md);
// the body moved verbatim. finalizeResponse calls it after the output-limit decision.
// Must not import tool-engine.ts or message-processor.ts.

import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import {
  buildCompletionFooter,
  checkCompletionClaim,
  findCompletionClaim,
  latestOpenTodos,
} from "./completion-check.js";
import { buildGroundingFootnote, findUnverifiedClaims } from "./grounding-check.js";
import type { FinalizeContext } from "./tool-engine-finalize.js";
import type { AttemptState, StreamCallState } from "./tool-engine-state.js";
import { logTelemetryFailure } from "./tool-engine-support.js";
import {
  buildVerificationFootnote,
  checkVerificationClaims,
  outcomesFromMessages,
  recordVerifications,
} from "./verification-claims.js";

/**
 * Runs the grounding check and the host checks on the final answer, streaming each note.
 * Returns every streamed note (grounding footnote, then host footers) for finalizeResponse
 * to append to the persisted messages, which the TUI re-renders from when the turn ends.
 */
export async function* runFinalAnswerChecks(
  attempt: AttemptState,
  stream: StreamCallState,
  scrubbed: Awaited<FinalizeContext["result"]["response"]>["messages"],
  cx: FinalizeContext,
): AsyncGenerator<StreamChunk, string[], unknown> {
  const { deps, isChitchat, taskContext } = cx;
  const _hostFooters: string[] = [];
  // Summary-phase grounding check (Agent Operating Contract, runtime
  // half). Soft-flag counts / file:line refs in the final synthesis
  // that don't appear in this turn's tool outputs — possible
  // hallucination. Never blocks: emits a grounding-flag event + a
  // warn toast + an inline advisory footnote. Only runs when the
  // turn actually produced tool output (a corpus to ground against)
  // and is not chitchat. See grounding-check.ts.
  if (
    process.env.MUONROI_DISABLE_GROUNDING_CHECK !== "1" &&
    !isChitchat &&
    stream._outputLimitAction !== "continue" &&
    attempt.assistantText.trim().length > 0
  ) {
    try {
      const _gParts: string[] = [];
      let _gHadTool = false;
      for (const _gm of scrubbed as Array<{ role?: string; content?: unknown }>) {
        if (!_gm || _gm.role === "assistant") continue;
        if (_gm.role === "tool") _gHadTool = true;
        const _gc = _gm.content;
        _gParts.push(typeof _gc === "string" ? _gc : JSON.stringify(_gc));
      }
      if (_gHadTool) {
        const _claims = findUnverifiedClaims(attempt.assistantText, _gParts.join("\n"));
        if (_claims.length > 0) {
          const _footnote = buildGroundingFootnote(_claims);
          _hostFooters.push(_footnote);
          attempt.assistantText += _footnote;
          yield { type: "content", content: _footnote };
          const _gar = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
            | { emitEvent: (e: unknown) => void }
            | undefined;
          const _claimTexts = _claims.map((c) => c.text);
          _gar?.emitEvent({
            t: "event",
            kind: "grounding-flag",
            claims: _claimTexts,
            count: _claims.length,
            ts: Date.now(),
          });
          _gar?.emitEvent({
            t: "event",
            kind: "toast",
            level: "warn",
            text: `grounding: ${_claims.length} unverified claim(s) — ${_claimTexts.join(", ")}`,
          });
          if (deps.session) {
            try {
              logInteraction(deps.session.id, "grounding_flag", {
                data: { claims: _claimTexts, count: _claims.length },
              });
            } catch (err) {
              // Intentional ignore: telemetry must never break the turn; logged at debug.
              logTelemetryFailure("grounding_flag", err);
            }
          }
        }
      }
    } catch (err) {
      // Best-effort: never break finalize, but a broken check must not vanish.
      logger.warn("orchestrator", "Grounding check failed; answer delivered without the footnote", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Host checks on the final answer (never rewrite it; footers are
  // appended, shown, persisted and logged):
  //  - test/build claims vs the session's RECORDED runs (bash,
  //    verification_run, run_gate, worker [host-verification] records);
  //  - orchestrator "the task is done" vs the pinned root goal's
  //    open_items, the latest todo list and FLOW implementation
  //    verification — without requiring a context_load call.
  if (
    process.env.MUONROI_DISABLE_GROUNDING_CHECK !== "1" &&
    !isChitchat &&
    stream._outputLimitAction !== "continue" &&
    attempt.assistantText.trim().length > 0
  ) {
    try {
      const _history = [...(deps.messages as unknown[]), ...(scrubbed as unknown[])];
      const _recorded = recordVerifications(deps.session?.id ?? "_anon", outcomesFromMessages(_history));
      const _vClaims = checkVerificationClaims(attempt.assistantText, _recorded);
      // The repository is read only when the answer actually claims completion.
      const _deliverables =
        deps.executionRole === "orchestrator" && findCompletionClaim(attempt.assistantText)
          ? await taskContext.deliverableRefusals?.()
          : undefined;
      const _completion =
        deps.executionRole === "orchestrator"
          ? checkCompletionClaim(
              attempt.assistantText,
              taskContext.working.snapshot(),
              taskContext.completionFacts?.() ?? null,
              latestOpenTodos(_history),
              _deliverables ?? [],
            )
          : null;
      const _har = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
        | { emitEvent: (e: unknown) => void }
        | undefined;
      if (_vClaims.length > 0) {
        const _footer = buildVerificationFootnote(_vClaims);
        _hostFooters.push(_footer);
        attempt.assistantText += _footer;
        yield { type: "content", content: _footer };
        const _texts = _vClaims.map((c) => `"${c.text}" (${c.reason})`);
        _har?.emitEvent({
          t: "event",
          kind: "grounding-flag",
          claims: _texts,
          count: _texts.length,
          ts: Date.now(),
        });
        _har?.emitEvent({
          t: "event",
          kind: "toast",
          level: "warn",
          text: `grounding: ${_texts.length} test/build claim(s) without a recorded run — ${_texts.join("; ")}`,
        });
        if (deps.session)
          logInteraction(deps.session.id, "verification_claim_flag", {
            data: { claims: _vClaims, recordedRuns: _recorded.length },
          });
      }
      if (_completion) {
        const _footer = buildCompletionFooter(_completion);
        _hostFooters.push(_footer);
        attempt.assistantText += _footer;
        yield { type: "content", content: _footer };
        _har?.emitEvent({
          t: "event",
          kind: "toast",
          level: "warn",
          text: `completion: answer says done but ${_completion.openItems.length + _completion.openTodos.length + _completion.deliverables.length} item(s) remain open${_completion.implementationVerification ? ` and FLOW verification is ${_completion.implementationVerification}` : ""}`,
        });
        if (deps.session)
          logInteraction(deps.session.id, "completion_check", {
            data: {
              status: "incomplete",
              claim: _completion.claim,
              rootGoal: _completion.rootGoal,
              openItems: _completion.openItems,
              openTodos: _completion.openTodos,
              implementationVerification: _completion.implementationVerification,
            },
          });
      }
    } catch (err) {
      logger.warn("orchestrator", "Final-answer host checks failed; answer delivered unchecked", {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
    }
  }
  return _hostFooters;
}
