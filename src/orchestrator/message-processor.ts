// MessageProcessor — runs one user turn of the main conversation: prepares it
// (abort ownership, turn-boundary resets, pre-stream hooks, PIL context, model
// routing, provider, vision, user message + write-ahead, session notes, system
// prompts) and hands the prepared turn to `executeToolEngine` (tool-engine.ts),
// which owns the streaming tool loop.
//
// Also home of the SessionStart-hook notice helpers and the pre-stream phase
// breadcrumb wrapper, exported for compaction-runner.ts and the tests.

import type { ModelMessage } from "ai";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { applyPilSuffix, getResponseToolSet } from "../pil/index.js";
import { isContinuationPhrase } from "../pil/layer1-intent.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import { getVisionGuidanceForTextOnly } from "../providers/mcp-vision-bridge.js";
import { detectProviderForModel, resolveModelRuntime } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import {
  canHandleImagesForTextOnlyModel,
  needsVisionProxy,
  planImageHandlingForTextOnlyModel,
  proxyVision,
} from "../providers/vision-proxy.js";
import { getRoutingPolicy } from "../router/policy.js";
import { decideStepRouting, getStepRouterConfig } from "../router/step-router.js";
import { routerStore } from "../router/store.js";
import { statusBarStore } from "../state/status-bar-store.js";
import { isDebugEnabled, type PipelineStep } from "../state/turn-trace.js";
import {
  getLastApprovedPlan,
  getNextMessageSequence,
  logInteraction,
  persistMessageWriteAhead,
} from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { logger } from "../utils/logger.js";
import { isProviderDisabled, loadValidSubAgents } from "../utils/settings";
import type { LegacyProvider, ProcessMessageObserver } from "./agent-options";
import { runPreStreamHooks } from "./pre-stream-hooks.js";
import { prepareTurnContext } from "./preprocessor.js";
import { applyModelConstraints, applyRateLimitRule, buildSystemPromptParts } from "./prompts";
import { refreshRecallNag, refreshSessionGuidance } from "./session-guidance.js";
import { executeToolEngine } from "./tool-engine.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";
import { armAbortVeto, claimTurnAbortScope, releaseTurnAbortScope } from "./turn-abort-scope.js";
import { applyTurnIntent, beginTurnBoundary, reportDedupReserves } from "./turn-boundary.js";
import { derivePilTurnValues, syncFlowWorkflow } from "./turn-pil-context.js";
import type { PrepEnv, TurnEnv } from "./turn-prep-env.js";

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
            return;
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

      // Re-detect provider if router picked a model from a different provider
      breadcrumb("pre-stream.providerRedetect.start", { sessionId: _sessionIdForBreadcrumbs });
      const turnProviderId = detectProviderForModel(turnModelId);
      let turnProvider: LegacyProvider;
      if (turnProviderId !== deps.providerId) {
        const disabled = isProviderDisabled(turnProviderId as ProviderId);
        // Even if the key is reachable, skip disabled providers
        const turnKey = !disabled
          ? await loadKeyForProvider(turnProviderId).catch((err: unknown) => {
              // No usable key for the re-detected provider is a normal outcome (it may
              // still run over OAuth below); log at debug so the reason is diagnosable.
              logger.debug("orchestrator", "[message-processor] no API key for re-detected provider", {
                providerId: turnProviderId,
                error: err instanceof Error ? err.message : String(err),
              });
              return null;
            })
          : null;
        // An OAuth-capable provider may be authenticated by subscription tokens
        // (no env API key). Detect that so the turn can still run over OAuth.
        let hasOAuth = false;
        if (!disabled) {
          try {
            const { getOAuthProviderConfig } = await import("../providers/auth/registry.js");
            const cfg = await getOAuthProviderConfig(turnProviderId as ProviderId);
            const tokens = cfg
              ? await cfg.loadTokensWithRefresh().catch((err: unknown) => {
                  logger.debug(
                    "orchestrator",
                    "[message-processor] OAuth token refresh failed for re-detected provider",
                    {
                      providerId: turnProviderId,
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                  return null;
                })
              : null;
            hasOAuth = !!tokens?.accessToken;
          } catch (err) {
            hasOAuth = false;
            logger.debug("orchestrator", "[message-processor] OAuth probe for re-detected provider failed", {
              providerId: turnProviderId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (turnKey || hasOAuth) {
          // OAuth XOR API key: the ASYNC factory injects OAuth (codex baseURL +
          // Bearer headers) when tokens exist for this provider, otherwise it
          // uses the env key. Using the sync factory here was the cross-provider
          // shadowing bug (it shipped a stale sk-proj key to api.openai.com).
          const { createProviderFactoryAsync } = await import("../providers/runtime.js");
          const built = await createProviderFactoryAsync(turnProviderId, turnKey ? { apiKey: turnKey } : {});
          turnProvider = built.factory;
        } else {
          // Router's provider unreachable or disabled — fall back to a non-disabled provider
          const fallback = await deps.councilManager.resolveNonDisabledFallback();
          turnModelId = fallback.modelId;
          turnProvider = deps.requireProvider();
        }
      } else if (isProviderDisabled(deps.providerId as ProviderId)) {
        if (orchestratorOnly)
          throw new Error(
            "The selected orchestrator provider is disabled. Enable it or explicitly choose another provider; no automatic substitution was made.",
          );
        // Session provider is disabled — find a non-disabled alternative
        const fallback = await deps.councilManager.resolveNonDisabledFallback();
        turnModelId = fallback.modelId;
        turnProvider = deps.requireProvider();
      } else {
        turnProvider = deps.requireProvider();
      }
      breadcrumb("pre-stream.providerRedetect.end", { sessionId: _sessionIdForBreadcrumbs });

      // E4: prepend one-shot cwd note when setCwd() changed the working directory
      // mid-session. Clears after injection so only the first subsequent turn sees it.
      const cwdNote = deps.getPendingCwdNote();
      deps.setPendingCwdNote(null);
      const messageForDb = cwdNote ? `${cwdNote}\n\n${userMessage}` : userMessage;
      // Append raw input so the model can distinguish system enrichment from user's original text.
      const rawSuffix = pilCtx.raw && pilCtx.raw !== enrichedMessage ? `\n\n[Raw user input]\n${pilCtx.raw}` : "";
      const messageForModel = (cwdNote ? `${cwdNote}\n\n${enrichedMessage}` : enrichedMessage) + rawSuffix;

      let userModelMessage: ModelMessage;
      let userEnrichedMessage: ModelMessage;
      if (images?.length) {
        const partsDb: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [
          { type: "text", text: messageForDb },
        ];
        const partsModel: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> =
          [{ type: "text", text: messageForModel }];
        for (const img of images) {
          partsDb.push({ type: "image", image: img.base64, mediaType: img.mediaType });
          partsModel.push({ type: "image", image: img.base64, mediaType: img.mediaType });
        }
        userModelMessage = { role: "user", content: partsDb };
        userEnrichedMessage = { role: "user", content: partsModel };
      } else {
        userModelMessage = { role: "user", content: messageForDb };
        userEnrichedMessage = { role: "user", content: messageForModel };
      }

      // Vision proxy: convert images to text for models that don't support vision.
      // Process BOTH the current user message and any historical messages that
      // still carry image parts — otherwise sending the conversation back to a
      // text-only provider (e.g. DeepSeek) fails with "unknown variant
      // `image_url`" once history contains an image from a prior turn.
      if (needsVisionProxy(turnModelId) && (turnHasImages || historyHasImages)) {
        breadcrumb("pre-stream.visionProxy.start", { sessionId: _sessionIdForBreadcrumbs });
        const stripImagesFromMessages = (msgs: ReadonlyArray<ModelMessage>): ModelMessage[] =>
          msgs.map((m) => {
            if (!Array.isArray(m.content)) return m;
            const textParts = (m.content as Array<{ type: string; text?: string }>).filter((p) => p.type === "text");
            const joined = textParts.map((p) => p.text ?? "").join("\n");
            return { ...m, content: joined || "[image removed — vision unavailable]" } as typeof m;
          });

        if (visionUnavailableNotice) {
          yield {
            type: "content",
            content: "[Vision: cannot analyze images — no vision API key or vision model available]\n",
          };
          if (historyHasImages) {
            deps.setMessages(
              stripImagesFromMessages(deps.messages).map((m) => {
                if (m.role !== "user" || typeof m.content !== "string") return m;
                return { ...m, content: `${m.content}\n\n${visionUnavailableNotice}` };
              }),
            );
          }
          if (turnHasImages) {
            userModelMessage = {
              role: "user",
              content: `${messageForDb}\n\n${visionUnavailableNotice}`,
            };
            userEnrichedMessage = {
              role: "user",
              content: `${messageForModel}\n\n${visionUnavailableNotice}`,
            };
          }
        } else {
          try {
            if (historyHasImages) {
              const historyResult = await proxyVision([...deps.messages], turnModelId, signal, deps.session?.id);
              if (historyResult.proxied) {
                deps.setMessages(historyResult.messages);
                yield {
                  type: "content",
                  content: `[Vision proxy: ${historyResult.imageCount} historical image(s) → text]\n`,
                };
              }
            }
            if (turnHasImages) {
              const proxyResult = await proxyVision(
                [userModelMessage, userEnrichedMessage],
                turnModelId,
                signal,
                deps.session?.id,
              );
              if (proxyResult.proxied) {
                userModelMessage = proxyResult.messages[0];
                userEnrichedMessage = proxyResult.messages[1];
                yield {
                  type: "content",
                  content: `[Vision proxy: ${proxyResult.imageCount} image(s) analyzed for ${turnModelId}]\n`,
                };
              }
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.warn(`[vision-proxy] message path failed: ${errMsg}`);
            const notice = visionUnavailableNotice ?? `[vision unavailable: ${errMsg}]`;
            yield { type: "content", content: "[Vision proxy: failed — images not sent to model]\n" };
            if (historyHasImages) {
              deps.setMessages(stripImagesFromMessages(deps.messages));
            }
            if (turnHasImages) {
              userModelMessage = { role: "user", content: `${messageForDb}\n\n${notice}` };
              userEnrichedMessage = { role: "user", content: `${messageForModel}\n\n${notice}` };
            }
          }
        }
        breadcrumb("pre-stream.visionProxy.end", { sessionId: _sessionIdForBreadcrumbs });
      }

      // Provenance is host-owned, never inferred from user text. It hides only
      // the wake receipt in the TUI; both full prompts remain in main's context.
      if (options?.internalActivity) {
        for (const message of [userModelMessage, userEnrichedMessage]) {
          message.providerOptions = { ...message.providerOptions, muonroi: { internalActivity: true } };
        }
      }
      // Phase A5 — write-ahead the user row so `recordUsage` mid-stream can
      // attribute usage to a real `message_seq` instead of falling back to
      // NULL (or to the previous turn's assistant seq for a session that has
      // multi-turn history). The post-stream `appendCompletedTurn(...)` path
      // upserts the same row to `status='completed'` via the
      // `ON CONFLICT(session_id, seq) DO UPDATE` clause in `appendMessages`.
      let userWriteAheadSeq: number | null = null;
      if (deps.session) {
        try {
          const seq = getNextMessageSequence(deps.session.id);
          // A failed INSERT must not leave the seq set: appendCompletedTurn
          // would then treat the user row as persisted and write only the reply.
          if (persistMessageWriteAhead(deps.session.id, seq, "user", JSON.stringify(userModelMessage))) {
            userWriteAheadSeq = seq;
          }
        } catch (err) {
          // Fail-open: if seq lookup throws, fall back to the legacy NULL
          // path. The forensics anomaly returns but the turn proceeds.
          logger.error(
            "orchestrator",
            `[message-processor] user message write-ahead failed: ${(err as Error).message}`,
            {
              sessionId: deps.session.id,
            },
          );
          userWriteAheadSeq = null;
        }
      }
      // Appended once the write-ahead settled, so it carries its seq (null = not persisted).
      deps.conversation.append(userModelMessage, userWriteAheadSeq);

      // Inject accumulated EE session guidance as a system message so the model
      // is informed of past warnings before making tool decisions this turn.
      // Keep one current snapshot, including after resume or compaction.
      let guidanceContent: string | undefined;
      if (deps.sessionEEGuidance.size > 0) {
        const lines = Array.from(deps.sessionEEGuidance.entries()).map(([, g]) => {
          const pct = Math.round(g.confidence * 100);
          return `- [${g.toolName}] ${g.message} (Why: ${g.why}) [${pct}%]`;
        });
        guidanceContent = `[EE Session Guidance — avoid these patterns when using tools]\n${lines.join("\n")}`;
      }
      refreshSessionGuidance(deps.conversation, guidanceContent);

      // Fix 3: inject pending recall-feedback nudge as a system message the
      // model can actually see. Previously recall reminders were yield-content
      // (UI-only) — the model never read them. Inject at turn start so the
      // agent can batch-rate hints at the beginning of its next response,
      // before diving into the user's new task. Keep one current snapshot.
      let recallContent: string | undefined;
      try {
        const { sessionRecallLedger, isRecallLedgerEnabled, isRecallNagSuppressed } = await import(
          "../ee/recall-ledger.js"
        );
        // Suppressed when the caller declared this turn MACHINE-READ (see
        // recall-ledger.ts). The nag would otherwise instruct a sub-agent whose
        // only job is to emit a verdict marker to go do EE bookkeeping first.
        if (isRecallLedgerEnabled() && !isRecallNagSuppressed()) {
          const pending = sessionRecallLedger.takeReminderIds(deps.session?.id ?? null, 10);
          if (pending.length > 0) {
            const hintLines = pending.map(
              (p) =>
                `  - ee_feedback(id="${p.id}", collection="${p.collection ?? "?"}", verdict=followed|ignored|noise)`,
            );
            recallContent =
              `↳ ${pending.length} earlier EE hint(s) still unrated. Rate the one(s) you actually ` +
              `acted on so the brain keeps what helped — this does NOT block the task; batch the ` +
              `ee_feedback call(s) alongside your work, don't stall the user's request on it.\n` +
              `Verdict: followed (you used it) | ignored (topical, didn't apply) | noise (wrong — needs reason).\n` +
              `${hintLines.join("\n")}\n` +
              `Rate once and move on — a hint you can't judge yet, leave for later; re-rating the same ` +
              `id does not help. If the brain is unreachable the verdict is queued, so never retry-loop on it.`;
          }
        }
      } catch (err) {
        logger.file("debug", "orchestrator", "Recall feedback reminder unavailable", { error: String(err) });
      }
      refreshRecallNag(deps.conversation, recallContent);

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

      // Phase 5 continuation fix: do not clear planContext on bare "tiếp tục"/"continue".
      // Re-hydrate from persisted approved plan if needed (cross-process or after abort).
      const _isCont = isContinuationPhrase(userMessage);
      if (!_isCont) {
        deps.setPlanContext(null);
      } else if (!deps.getPlanContext()) {
        const _p = getLastApprovedPlan(deps.session?.id ?? "");
        if (_p) deps.setPlanContext(_p);
      }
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
