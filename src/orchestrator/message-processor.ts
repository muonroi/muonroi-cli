// MessageProcessor — drives one user turn of the main conversation. `run()`
// sequences the pre-stream phases, each a module with one job, then hands the
// prepared turn to `executeToolEngine` (tool-engine.ts), which owns the
// streaming tool loop:
//   turn-abort-scope.ts    own/borrow the abort controller; arm + release the user-veto listener
//   turn-boundary.ts       per-turn resets; budget flag + intent fields; dedup re-serve report
//   pre-stream-hooks.ts    readiness waits and hooks (yields the SessionStart notice)
//   preprocessor.ts        background PIL preparation (prepareTurnContext)
//   turn-pil-context.ts    workflow sync; PIL-derived values and telemetry
//   turn-model-routing.ts  router, vision plan, routing row (a HALT ends the turn); SAMR step routing
//   turn-provider.ts       provider for the routed model (a fallback rewrites the model)
//   turn-user-message.ts   user message pair; provenance, write-ahead, append
//   turn-vision-proxy.ts   images -> text for a text-only model
//   turn-context-notes.ts  EE guidance + recall nag; approved-plan carry-over (after the prompts)
//   turn-system-prompt.ts  system prompts and model runtime
// Phases read the LIVE deps through TurnEnv/PrepEnv (turn-prep-env.ts) and
// return values; generator phases are entered with `yield*`; throws propagate.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { routerStore } from "../router/store.js";
import { isDebugEnabled, type PipelineStep } from "../state/turn-trace.js";
import type { StreamChunk } from "../types/index";
import type { ProcessMessageObserver } from "./agent-options";
import { runPreStreamHooks } from "./pre-stream-hooks.js";
import { prepareTurnContext } from "./preprocessor.js";
import { executeToolEngine } from "./tool-engine.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";
import { armAbortVeto, claimTurnAbortScope, releaseTurnAbortScope } from "./turn-abort-scope.js";
import { applyTurnIntent, beginTurnBoundary, reportDedupReserves } from "./turn-boundary.js";
import { carryOverPlanContext, refreshTurnSessionNotes } from "./turn-context-notes.js";
import { decideTurnStepRouting, routeTurnModel } from "./turn-model-routing.js";
import { derivePilTurnValues, syncFlowWorkflow } from "./turn-pil-context.js";
import type { PrepEnv, TurnEnv } from "./turn-prep-env.js";
import { resolveTurnProvider } from "./turn-provider.js";
import { buildTurnSystemPrompts } from "./turn-system-prompt.js";
import { buildUserMessagePair, commitUserMessage } from "./turn-user-message.js";
import { proxyTurnVision } from "./turn-vision-proxy.js";

// Re-exports, so every caller keeps importing from message-processor.js:
// stripDsmlMarkup (dsml-markup.ts leaf, also used by the tool-engine phases), the
// pre-stream phase wrapper (pre-stream-phase.ts), the SessionStart-hook notice
// helpers (session-start-notice.ts; compaction-runner.ts imports one from here)
// and the DI surface, declared once in tool-engine-deps.ts.
export { stripDsmlMarkup } from "./dsml-markup.js";
export { preStreamPhase } from "./pre-stream-phase.js";
export {
  formatSessionStartHookNotice,
  reinjectTaggedSessionStartAcrossCompaction,
  SESSION_START_SYSTEM_TAG,
  sanitizeHookOutput,
} from "./session-start-notice.js";
export type { MessageProcessorDeps } from "./tool-engine-deps.js";

/**
 * MessageProcessor — one user turn.
 *
 * Lifecycle:
 *   const processor = new MessageProcessor(deps);
 *   yield* processor.run(userMessage, observer, images);
 *
 * Constructed per call (heap allocation is negligible against the streamText
 * cost), matching the StreamRunner / CouncilManager pattern.
 */

export class MessageProcessor {
  constructor(private deps: MessageProcessorDeps) {}

  async *run(
    userMessage: string,
    observer?: ProcessMessageObserver,
    images?: Array<{ path: string; mediaType: string; base64: string }>,
    options?: { retainModel?: boolean; internalActivity?: boolean },
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const deps = this.deps;
    const { ownsController, signal } = claimTurnAbortScope(deps);
    beginTurnBoundary(deps, userMessage);

    const aborter = armAbortVeto(deps, signal);
    // Pre-engine exits (the orchestrator HALT return, a throw, a consumer .return() at a
    // pre-engine yield) never reach the engine finally below, which releases the abort
    // scope first on the engine path; this outer finally releases it for them.
    let abortReleased = false;
    try {
      const turnIntent = applyTurnIntent(deps, userMessage);
      userMessage = turnIntent.userMessage;
      const _budgetOverride = turnIntent._budgetOverride;

      const _sessionIdForBreadcrumbs = deps.session?.id;

      const turnEnv: TurnEnv = { deps, signal, sessionIdForBreadcrumbs: _sessionIdForBreadcrumbs };

      yield* runPreStreamHooks(turnEnv, userMessage);

      const _debugOn = isDebugEnabled();
      const _debugSteps: PipelineStep[] = [];
      const _debugTurnId = deps.messages.filter((m) => m.role === "user").length + 1;
      const prepEnv: PrepEnv = { ...turnEnv, debug: { on: _debugOn, steps: _debugSteps } };

      // Start optional background enrichment; the leader receives the original prompt immediately.
      breadcrumb("pre-stream.pilPrep.start", { sessionId: _sessionIdForBreadcrumbs });
      const prepResult = prepareTurnContext(deps, userMessage, _budgetOverride);
      breadcrumb("pre-stream.pilPrep.end", { sessionId: _sessionIdForBreadcrumbs });
      const { pilCtx, pilSupplement, _stepCeiling, _pilStart, _naturalCeiling, _ceilingTaskType, _ceilingSize } =
        prepResult;

      try {
        syncFlowWorkflow(deps, pilCtx);

        // Track whether forced-finalize is needed (set by stopWhen when the
        // ceiling fires). Read AFTER the streamText fullStream finishes.
        const _ceilingHit = false;

        const { isChitchat, enrichedMessage, _pilEnrichmentDeltaSnapshot } = await derivePilTurnValues(
          prepEnv,
          userMessage,
          pilCtx,
          _pilStart,
        );

        const routing = yield* routeTurnModel(prepEnv, userMessage, pilCtx, images, options);
        if (routing.kind === "halt") return;
        const {
          turnStartMs,
          taskHash,
          routingMode,
          orchestratorOnly,
          historyHasImages,
          turnHasImages,
          visionUnavailableNotice,
        } = routing;
        const { turnModelId, turnProvider } = await resolveTurnProvider(turnEnv, routing.turnModelId, orchestratorOnly);

        const userPair = buildUserMessagePair(deps, userMessage, enrichedMessage, pilCtx, images);
        const { userModelMessage, userEnrichedMessage } = yield* proxyTurnVision(turnEnv, {
          ...userPair,
          turnModelId,
          turnHasImages,
          historyHasImages,
          visionUnavailableNotice,
        });

        const userWriteAheadSeq = commitUserMessage(deps, userModelMessage, userEnrichedMessage, options);

        await refreshTurnSessionNotes(deps);

        const provider = turnProvider;
        const {
          subagents,
          _pilResponseTools,
          _hasResponseTools,
          systemParts,
          toolTurnParts,
          playwrightGuidance,
          system,
          toolTurnSystem,
          runtime,
          modelInfo,
        } = buildTurnSystemPrompts(deps, pilCtx, isChitchat, turnModelId, userMessage);

        const { stepRouterPhase, phase2Runtime } = decideTurnStepRouting(
          prepEnv,
          turnModelId,
          orchestratorOnly,
          routingMode,
        );

        carryOverPlanContext(deps, userMessage);
        const attemptedOverflowRecovery = false;
        // Stream-retry state: track how many transient retries have been attempted
        // for the current turn. Reset to 0 on each new user turn (we're in processMessage).
        const streamRetryCount = 0;
        const MAX_STREAM_RETRIES = 2; // 3 total attempts = 1 first try + 2 retries
        // Re-steer budget for a tool-call emitted as plain text (wrong dialect). One
        // corrective retry: if the model still emits text instead of invoking the
        // tool, we surface the warning and stop rather than loop. Loop-persistent so
        // a model that degrades every step can't burn unbounded re-steers.
        const textToolReSteerCount = 0;
        const MAX_TEXT_TOOL_RESTEER = 2; // DeepSeek often needs 2 re-steers (DSML text → real tool call)
        const patternLoopInjectCount = 0;
        const patternLoopForceHalt = false;
        const agentLoopDecisionCount = 0;
        const MAX_AGENT_LOOP_DECISIONS = 2;
        try {
          yield* executeToolEngine({
            deps,
            ownsController,
            stepRouterPhase,
            phase2Runtime,
            runtime,
            modelInfo,
            _debugSteps,
            _ceilingHit,
            userMessage,
            pilCtx,
            pilSupplement,
            turnModelId,
            turnProvider,
            _stepCeiling,
            userModelMessage,
            userEnrichedMessage,
            signal,
            observer,
            taskHash,
            provider,
            system,
            toolTurnSystem,
            routerStore,
            attemptedOverflowRecovery,
            patternLoopForceHalt,
            userWriteAheadSeq,
            streamRetryCount,
            MAX_STREAM_RETRIES,
            subagents,
            systemParts,
            toolTurnParts,
            playwrightGuidance,
            _hasResponseTools,
            _pilResponseTools,
            patternLoopInjectCount,
            agentLoopDecisionCount,
            MAX_AGENT_LOOP_DECISIONS,
            _naturalCeiling,
            _ceilingTaskType,
            _ceilingSize,
            textToolReSteerCount,
            MAX_TEXT_TOOL_RESTEER,
            turnStartMs,
            _debugOn,
            _debugTurnId,
            _pilEnrichmentDeltaSnapshot,
            isChitchat,
          });
        } finally {
          releaseTurnAbortScope(deps, { ownsController, signal }, aborter);
          abortReleased = true;
          reportDedupReserves(deps);
        }
      } finally {
        pilSupplement.cancel();
      }
    } finally {
      if (!abortReleased) releaseTurnAbortScope(deps, { ownsController, signal }, aborter);
    }
  }
}
