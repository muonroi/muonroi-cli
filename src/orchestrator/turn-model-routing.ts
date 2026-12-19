// One job: choose the model a user turn runs on — the per-turn router
// (decide(), with the project pin and the orchestrator's no-substitution rule),
// the vision plan for a text-only model, the routing interaction row — and the
// turn's SAMR step routing. Moved from MessageProcessor.run
// (message-processor.ts) unchanged, except that the orchestrator spend-cap
// HALT returns the outcome `{ kind: "halt" }` for the driver to end the turn on.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import type { PipelineContext } from "../pil/types.js";
import { resolveModelRuntime } from "../providers/runtime.js";
import {
  canHandleImagesForTextOnlyModel,
  needsVisionProxy,
  planImageHandlingForTextOnlyModel,
} from "../providers/vision-proxy.js";
import { getRoutingPolicy } from "../router/policy.js";
import { decideStepRouting, getStepRouterConfig } from "../router/step-router.js";
import { statusBarStore } from "../state/status-bar-store.js";
import { logInteraction } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import type { PrepEnv } from "./turn-prep-env.js";

type RoutingMode = ReturnType<typeof getRoutingPolicy>["mode"];

/** The routing outcome: the orchestrator refused (the turn ends), or the values later phases read. */
export type TurnRouting =
  | { readonly kind: "halt" }
  | {
      readonly kind: "routed";
      readonly turnStartMs: number;
      readonly turnModelId: string;
      readonly taskHash: string | null;
      readonly routingMode: RoutingMode;
      readonly orchestratorOnly: boolean;
      readonly historyHasImages: boolean;
      readonly turnHasImages: boolean;
      readonly visionUnavailableNotice: string | null;
    };

/** Route the turn's model (router, vision plan, routing row); yields the refusal / vision notices. */
export async function* routeTurnModel(
  env: PrepEnv,
  userMessage: string,
  pilCtx: PipelineContext,
  images: Array<{ path: string; mediaType: string; base64: string }> | undefined,
  options: { retainModel?: boolean; internalActivity?: boolean } | undefined,
): AsyncGenerator<StreamChunk, TurnRouting, unknown> {
  const { deps, sessionIdForBreadcrumbs: _sessionIdForBreadcrumbs } = env;
  const { on: _debugOn, steps: _debugSteps } = env.debug;
  // ROUTE-11: Per-turn model routing via decide() — picks cheapest capable model
  const turnStartMs = Date.now();
  let turnModelId = deps.modelId;
  let taskHash: string | null = null;
  let routeReason: string | null = null;
  const routingPolicy = getRoutingPolicy(deps.bash.getCwd());
  const orchestratorOnly = deps.executionRole === "orchestrator";
  const routingMode = orchestratorOnly || options?.retainModel ? "fixed" : routingPolicy.mode;
  const routingSource = orchestratorOnly
    ? "orchestrator-flagship"
    : options?.retainModel
      ? "retain-model"
      : routingPolicy.source;
  let suggestedModel: string | undefined;
  const historyHasImages = deps.messages.some(
    (m) => Array.isArray(m.content) && (m.content as Array<{ type: string }>).some((p) => p.type === "image"),
  );
  const turnHasImages = (images?.length ?? 0) > 0;
  let visionUnavailableNotice: string | null = null;
  const _routeStart = Date.now();
  breadcrumb("pre-stream.routerDecide.start", { sessionId: _sessionIdForBreadcrumbs });
  // Gap (d) / round-2 fix: a project-level `.muonroi-cli/settings.json`
  // `{"model": "..."}` pin is an explicit instruction, not a mere default
  // the per-turn router may second-guess for the MAIN conversation turn
  // (see `isModelPinnedByProject`'s doc comment) — but the cap/budget
  // reservation + downgrade-chain/halt check must still run against
  // whatever model actually ends up executing. Passing `forcedModel` makes
  // decide() skip ONLY the free model-choice classifier ladder
  // (role/PIL/hot/warm/cold) while still routing the pinned model through
  // the SAME capCheck any other decision goes through — see
  // `DecideOpts.forcedModel`'s doc comment in router/decide.ts. A prior
  // version of this fix skipped decide() entirely for a pinned turn, which
  // also skipped that cap check (round-2 refuter finding, HIGH). Cheap
  // sub-tasks (tool-loop rounds in tool-engine.ts, council sub-tasks) call
  // decide()/routeModel() through their own, separate paths and are
  // unaffected — they may still downgrade independently of the pin.
  {
    const pinnedModel = routingMode === "fixed" ? deps.modelId : undefined;
    try {
      const { decide } = await import("../router/decide.js");
      const compactionMsg = deps.messages.find(
        (m) => typeof m.content === "string" && m.content.startsWith("[Context checkpoint summary]"),
      );
      const compactionSummary =
        compactionMsg && typeof compactionMsg.content === "string"
          ? compactionMsg.content.slice("[Context checkpoint summary]".length).trim()
          : null;

      const routeDecision = await decide(userMessage, {
        tenantId: "local",
        cwd: deps.bash.getCwd(),
        defaultModel: deps.modelId,
        defaultProvider: deps.providerId,
        routingMode,
        refuseModelSubstitution: orchestratorOnly,
        ...(pinnedModel
          ? {
              forcedModel: pinnedModel,
              forcedReason:
                routingSource === "project-model-pin" ? "project-model-pin" : `routing-fixed:${routingSource}`,
            }
          : {}),
        pil: {
          domain: pilCtx.domain,
          taskType: pilCtx.taskType,
          confidence: pilCtx.confidence,
          flowPhase: pilCtx.flowPhase ?? null,
          activeRunId: pilCtx.activeRunId ?? null,
          recentTurnsSummary: deps.buildRecentTurnsSummary(),
          projectSize: deps.estimateProjectSize(),
          filesTouched: deps.countFilesTouched(),
          mode: deps.mode,
          turnIndex: deps.messages.filter((m) => m.role === "user").length,
          messageCount: deps.messages.length,
          compactionCount: deps.getCompactionStats().count,
          totalSavedTokens: deps.getCompactionStats().totalSaved,
          compactionSummary,
        },
      });
      if (orchestratorOnly && routeDecision.model === "HALT") {
        yield {
          type: "content",
          content: `Request refused: the selected orchestrator model exceeds the configured spend cap (${routeDecision.reason}). No model was substituted.\n`,
        };
        return { kind: "halt" };
      }
      if (routeDecision.model && routeDecision.model !== "HALT") {
        // Respect user's default model when it has a vision proxy and the
        // current turn (or history) has images — the proxy will convert
        // images to text, so there's no need to switch to a vision-capable
        // (and usually pricier / rate-limited) model.
        const defaultHasVisionProxy = needsVisionProxy(deps.modelId);
        const imagesOnTurn = turnHasImages || historyHasImages;
        const canHandleImages =
          !defaultHasVisionProxy || !imagesOnTurn || (await canHandleImagesForTextOnlyModel(deps.modelId));
        const skipVisionRoute = defaultHasVisionProxy && imagesOnTurn && canHandleImages;
        if (!orchestratorOnly && !skipVisionRoute) {
          turnModelId = routeDecision.model;
        }
      }
      taskHash = routeDecision.taskHash ?? null;
      routeReason = routeDecision.reason ?? null;
      suggestedModel = routeDecision.suggestedModel;
      statusBarStore.setState({ routing_mode: routingMode, suggested_model: suggestedModel });
      // Update status bar with router switch info. Also reset back to the
      // session default when the router does NOT switch on this turn —
      // otherwise the bar stays "stuck" showing the previously-routed model
      // (e.g. claude-sonnet-4-6) on later turns that actually run on the
      // user's chosen default (e.g. deepseek-v4-flash).
      if (turnModelId !== deps.modelId) {
        statusBarStore.setState({ routed_from: deps.modelId, model: turnModelId });
      } else {
        const prev = statusBarStore.getState();
        if (prev.routed_from || prev.model !== deps.modelId) {
          statusBarStore.setState({ routed_from: null, model: deps.modelId });
        }
      }
      if (_debugOn) {
        _debugSteps.push({
          name: "Router",
          duration_ms: Date.now() - _routeStart,
          input_summary: `default=${deps.modelId}`,
          output_summary: turnModelId !== deps.modelId ? `routed→${turnModelId}` : `kept ${turnModelId}`,
        });
      }
    } catch (err) {
      if (orchestratorOnly) throw err;
      // Router unavailable — use session default model (skip if provider is disabled)
      logger.file("warn", "orchestrator", "Main routing failed; retaining session model", {
        error: err instanceof Error ? err.message : String(err),
        routingMode,
        routingSource,
      });
      routeReason = "router-error:session-default";
      statusBarStore.setState({ routing_mode: routingMode, suggested_model: undefined });
    }
    breadcrumb("pre-stream.routerDecide.end", { sessionId: _sessionIdForBreadcrumbs });
  }

  if (needsVisionProxy(turnModelId) && (turnHasImages || historyHasImages)) {
    breadcrumb("pre-stream.visionPlan.start", { sessionId: _sessionIdForBreadcrumbs });
    const imageCount = turnHasImages ? images!.length : 1;
    const plan = await planImageHandlingForTextOnlyModel({
      primaryModelId: turnModelId,
      imageCount,
    });
    if (plan.strategy === "native_model" && !orchestratorOnly) {
      turnModelId = plan.fallback.modelId;
      routeReason = routeReason ? `${routeReason}; vision-native-fallback` : "vision-native-fallback";
      yield {
        type: "content",
        content: `[Vision: routed to ${plan.fallback.modelId} — no proxy backend; using native image support]\n`,
      };
    } else if (plan.strategy === "unavailable" || (plan.strategy === "native_model" && orchestratorOnly)) {
      visionUnavailableNotice =
        plan.strategy === "unavailable"
          ? plan.notice
          : "The orchestrator model was retained. Delegate image analysis to a suitable worker instead of switching the main model.";
    }
    breadcrumb("pre-stream.visionPlan.end", { sessionId: _sessionIdForBreadcrumbs });
  }

  // Interaction log: model routing
  try {
    if (deps.session) {
      const promoted = turnModelId !== deps.modelId;
      logInteraction(deps.session.id, "routing", {
        model: turnModelId,
        eventSubtype: promoted ? "promoted" : "default",
        data: {
          defaultModel: deps.modelId,
          routedModel: turnModelId,
          promoted,
          // promo-cap(...) tag appears here when the promotion ceiling clamped
          // an EE premium pick down to balanced — queryable via event_subtype +
          // data.reason to audit cost-leak prevention (session 89b34ce9a4e8 class).
          reason: routeReason,
          routingMode,
          routingSource,
          suggestedModel,
          taskHash,
          pilTaskType: pilCtx.taskType ?? null,
          pilIntentKind: pilCtx.intentKind ?? null,
        },
      });
    }
  } catch {
    /* fail-open */
  }
  return {
    kind: "routed",
    turnStartMs,
    turnModelId,
    taskHash,
    routingMode,
    orchestratorOnly,
    historyHasImages,
    turnHasImages,
    visionUnavailableNotice,
  };
}

/** Decide the SAMR step routing (phase-1/phase-2 models) for the routed model. */
export function decideTurnStepRouting(
  env: PrepEnv,
  turnModelId: string,
  orchestratorOnly: boolean,
  routingMode: RoutingMode,
): {
  stepRouterPhase: "phase1" | "phase2" | "done";
  phase2Runtime: ReturnType<typeof resolveModelRuntime> | null;
} {
  const { deps } = env;
  const { on: _debugOn, steps: _debugSteps } = env.debug;
  // Keep the user's static routing choice. Server advice is optional leader information.
  const stepRouterCfg = getStepRouterConfig();
  // Parity fix (G3): same pin the earlier decide()/forcedModel gate uses
  // (see "Gap (d) / round-2 fix" above) — SAMR must not downgrade a
  // pinned orchestrator turn's tool-continuation steps. See
  // decideStepRouting's `opts.pinned` doc comment in router/step-router.ts.
  const stepRouterDecision = orchestratorOnly
    ? { phase1ModelId: turnModelId, phase2ModelId: null, reason: "orchestrator owns explicit worker dispatch" }
    : decideStepRouting(turnModelId, deps.providerId, stepRouterCfg, {
        pinned: routingMode !== "auto",
      });
  const stepRouterPhase: "phase1" | "phase2" | "done" = stepRouterDecision.phase2ModelId ? "phase1" : "done";
  const phase2Runtime = stepRouterDecision.phase2ModelId
    ? resolveModelRuntime(stepRouterDecision.phase2ModelId, { stage: "main", sessionId: deps.session?.id })
    : null;
  if (stepRouterDecision.phase2ModelId && _debugOn) {
    _debugSteps.push({
      name: "StepRouter",
      duration_ms: 0,
      input_summary: `phase1=${turnModelId}`,
      output_summary: stepRouterDecision.reason,
    });
  }
  return { stepRouterPhase, phase2Runtime };
}
