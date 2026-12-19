// MessageProcessor — runs one user turn of the main conversation: prepares it
// (abort ownership, turn-boundary resets, pre-stream hooks, PIL context, model
// routing, provider, vision, user message + write-ahead, session notes, system
// prompts) and hands the prepared turn to `executeToolEngine` (tool-engine.ts),
// which owns the streaming tool loop.
//
// Also home of the SessionStart-hook notice helpers and the pre-stream phase
// breadcrumb wrapper, exported for compaction-runner.ts and the tests.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { applyPilSuffix, getResponseToolSet } from "../pil/index.js";
import { getVisionGuidanceForTextOnly } from "../providers/mcp-vision-bridge.js";
import { resolveModelRuntime } from "../providers/runtime.js";
import { routerStore } from "../router/store.js";
import { isDebugEnabled, type PipelineStep } from "../state/turn-trace.js";
import type { StreamChunk } from "../types/index";
import { loadValidSubAgents } from "../utils/settings";
import type { ProcessMessageObserver } from "./agent-options";
import { runPreStreamHooks } from "./pre-stream-hooks.js";
import { prepareTurnContext } from "./preprocessor.js";
import { applyModelConstraints, applyRateLimitRule, buildSystemPromptParts } from "./prompts";
import { executeToolEngine } from "./tool-engine.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";
import { armAbortVeto, claimTurnAbortScope, releaseTurnAbortScope } from "./turn-abort-scope.js";
import { applyTurnIntent, beginTurnBoundary, reportDedupReserves } from "./turn-boundary.js";
import { carryOverPlanContext, refreshTurnSessionNotes } from "./turn-context-notes.js";
import { decideTurnStepRouting, routeTurnModel } from "./turn-model-routing.js";
import { derivePilTurnValues, syncFlowWorkflow } from "./turn-pil-context.js";
import type { PrepEnv, TurnEnv } from "./turn-prep-env.js";
import { resolveTurnProvider } from "./turn-provider.js";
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
 * MessageProcessor — extracted streaming turn loop.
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
      const subagents = loadValidSubAgents();
      const _pilResponseTools = getResponseToolSet(pilCtx, deps.providerId);
      const _hasResponseTools = Object.keys(_pilResponseTools).length > 0;
      const systemParts = buildSystemPromptParts(
        deps.bash.getCwd(),
        deps.mode,
        deps.bash.getSandboxMode(),
        deps.getPlanContext(),
        subagents,
        deps.bash.getSandboxSettings(),
        deps.providerId,
        deps.getResumeDigest(),
        { chitchat: isChitchat, permissionMode: deps.permissionMode, executionRole: deps.executionRole },
      );
      // F3c — tool-turn system prompt: same context, but skips native-capabilities
      // and skills sections (~4K tokens) that the model already saw on the first
      // call.  The orchestrator switches to this on the 2nd+ streamText invocation.
      const toolTurnParts = buildSystemPromptParts(
        deps.bash.getCwd(),
        deps.mode,
        deps.bash.getSandboxMode(),
        deps.getPlanContext(),
        subagents,
        deps.bash.getSandboxSettings(),
        deps.providerId,
        deps.getResumeDigest(),
        {
          chitchat: isChitchat,
          toolTurn: true,
          permissionMode: deps.permissionMode,
          executionRole: deps.executionRole,
        },
      );
      if (deps.getResumeDigest()) deps.setResumeDigest(null);
      // Skip vision/playwright guidance unless the user's message has a URL
      // or browser/screenshot vocabulary. ~400 tokens of routing hints
      // the model only needs when it might call a browser MCP.
      const _browserGuidanceNeeded =
        /https?:\/\/\S+|\b(screenshot|browser|playwright|chrome|figma|canva|render|webpage|website|url|hyperlink|navigate|click|scrape)\b/i.test(
          userMessage,
        );
      const playwrightGuidance = isChitchat || !_browserGuidanceNeeded ? "" : getVisionGuidanceForTextOnly(turnModelId);
      // Rate-limit rule: the agent-facing half of 429 handling (the CLI half is
      // the ledger, retry and parallel-agent guard). Chitchat spawns nothing.
      const withRateRule = (s: string) => (isChitchat ? s : applyRateLimitRule(s, turnModelId));
      const system = withRateRule(
        applyModelConstraints(
          applyPilSuffix(
            `${systemParts.staticPrefix}${playwrightGuidance}${systemParts.dynamicSuffix}`,
            pilCtx,
            _hasResponseTools,
          ),
          turnModelId,
        ),
      );
      // Tool-turn system: same template as system but with toolTurn-prefix
      const toolTurnSystem = withRateRule(
        applyModelConstraints(
          applyPilSuffix(
            `${toolTurnParts.staticPrefix}${playwrightGuidance}${toolTurnParts.dynamicSuffix}`,
            pilCtx,
            _hasResponseTools,
          ),
          turnModelId,
        ),
      );
      const runtime = resolveModelRuntime(turnModelId, {
        stage: "main",
        sessionId: deps.session?.id,
        reasoningEffort: deps.reasoningEffort,
      });
      const modelInfo = runtime.modelInfo;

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
      // Silent-hang guard: set true when the stall watchdog aborts a stuck stream.
      // Reset before each streamText attempt; read in the stream catch to surface a
      // clear toast and SKIP the transient-retry (a stalled provider just stalls
      // again, wasting another full timeout of silence).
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
        reportDedupReserves(deps);
      }
    } finally {
      pilSupplement.cancel();
    }
  }
}
