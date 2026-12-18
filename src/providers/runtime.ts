import { createHash } from "node:crypto";
import { wrapLanguageModel } from "ai";
import { getModelInfo } from "../models/registry.js";
import { foldProviderSystemMessages } from "../orchestrator/system-message-fold.js";
import type { ModelInfo, ModelRateLimits, ReasoningEffort } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { getReasoningEffortForModel, loadUserSettings, type RateLimitOverride } from "../utils/settings.js";
import { getProviderCapabilities, resolveMaxOutputTokens } from "./capabilities.js";
import { getCustomProvider, splitCustomModelId } from "./custom/config.js";
import { isProviderDefaultApiBase, PROVIDER_ENDPOINTS } from "./endpoints.js";
import { loadKeyForProvider } from "./keychain.js";
import { ceilingForCall, type GateStage, wrapModelWithGate } from "./model-gate.js";
import { getProviderStrategy } from "./strategies/registry.js";
import { createSubscriptionFallback, type ProviderAuthMode } from "./subscription-fallback.js";
import { wrapModelWithToolMarkupGuard } from "./tool-markup-guard.js";
import { ALL_PROVIDER_IDS, type ProviderId } from "./types.js";

/**
 * Bước 2 — attribution carrier for the metered gate (H8). A resolve site passes
 * its pipeline stage + session so every doStream/doGenerate through the returned
 * model is metered under the right stage. Omitting it is honest, not fatal: the
 * meter records `unattributed` rather than guessing `main`.
 */
export interface ResolveRuntimeOpts {
  stage?: GateStage;
  sessionId?: string;
  reasoningEffort?: ReasoningEffort;
  /**
   * Prompt-cache affinity only (never metering): the id hashed into the
   * provider's affinity headers. Defaults to `sessionId`. Detached workers pass
   * their host seed here (Agent.getPromptCacheSessionId), so their headers use
   * the same key as their openai.promptCacheKey.
   */
  cacheSessionId?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ProviderFactory = ((modelId: string) => any) & {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  responses?: (modelId: string) => any;
  /** Provider-level options to merge into providerOptions[<provider>] on every call. */
  defaultProviderOptions?: Record<string, unknown>;
  /** AI SDK top-level call params to strip (backend doesn't accept them). */
  unsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
  /** The provider this factory talks to. Stamped by createProviderFactory. */
  providerId?: ProviderId;
  authModeForModel?: (modelId: string) => ProviderAuthMode;
};

export interface ProviderFactoryResult {
  id: ProviderId;
  factory: ProviderFactory;
}

export interface ResolvedModelRuntime {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: any;
  modelId: string;
  /** Per-dispatch effort, retained across continuations and batch calls. */
  reasoningEffort?: ReasoningEffort;
  modelInfo?: ModelInfo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  providerOptions?: any;
  /** Top-level streamText params to omit (backend doesn't accept them). */
  unsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
}

/**
 * Session-scoped registry of the most-recently-built factory per provider.
 * It is the ONLY way a model reaches a factory: `factoryForModel` derives the
 * factory from the model's own provider, so provider A's factory can never be
 * paired with provider B's model (a real hazard in sub-task paths like
 * compaction that used to inherit the parent session's factory). Boot warms an
 * entry for every credentialed provider (see ./warm.ts). Single-orchestrator
 * invariant (v1, see CQ-16a) makes a module-level map safe. Last-built wins, so
 * a /model key change that rebuilds a provider's factory refreshes the entry.
 */
const providerFactoryRegistry = new Map<ProviderId, ProviderFactory>();

/** Test seam: clear the registry between cases so entries never leak across specs. */
export function __resetProviderFactoryRegistry(): void {
  providerFactoryRegistry.clear();
}

/**
 * Whether a factory for `id` was already built this session.
 *
 * Used by the boot warm-up to avoid CLOBBERING a factory that was built with
 * session-specific options (custom baseURL, OAuth headers) with a plainer one.
 */
export function hasProviderFactory(id: ProviderId): boolean {
  return providerFactoryRegistry.has(id);
}

/** Forget a provider's factory (a custom provider was removed): its models must stop resolving to it. */
export function dropProviderFactory(id: ProviderId | string): boolean {
  return providerFactoryRegistry.delete(id as ProviderId);
}

/** The providers that have a factory this session. */
export function registeredProviderIds(): ProviderId[] {
  return [...providerFactoryRegistry.keys()];
}

export function authModeForModel(modelId: string): ProviderAuthMode | undefined {
  const info = getModelInfo(modelId);
  return info?.provider
    ? providerFactoryRegistry.get(info.provider as ProviderId)?.authModeForModel?.(info.id)
    : undefined;
}

/**
 * Resolve the base URL a factory should actually be built with, folding in a
 * user-set `providers.<id>.baseURL` (a third-party gateway / proxy).
 *
 * This lives at the factory choke point on purpose. Before, the override was
 * honored only inside the OAuth branch of `createProviderFactoryAsync`, so a
 * provider without OAuth (anthropic) silently fell back to its default apiBase
 * — and council sub-calls, which call `createProviderFactory(id, {apiKey})`
 * with no baseURL at all, bypassed it on every provider. Resolving here means
 * every path (orchestrator, council, warm-up) lands on the same URL.
 *
 * Precedence: an explicit caller override (`--base-url`, or the OAuth backend
 * URL) wins, because a value that is not any provider's default apiBase is a
 * deliberate per-run choice. A caller value that IS a default is derived state
 * and yields to the user's setting.
 */
function resolveFactoryBaseURL(id: ProviderId, callerBaseURL?: string): string | undefined {
  if (callerBaseURL && !isProviderDefaultApiBase(callerBaseURL)) return callerBaseURL;
  return loadUserSettings()?.providers?.[id]?.baseURL ?? callerBaseURL;
}

/** Built-in ids never read settings; only a non-built-in name is looked up as a custom provider. */
function isConfiguredCustomProvider(id: ProviderId | string): boolean {
  return !(ALL_PROVIDER_IDS as readonly string[]).includes(id) && getCustomProvider(id) !== undefined;
}

/**
 * Phase 12.2-G4: thin dispatcher delegating to the provider strategy registry.
 * Each provider's SDK wiring + `factory.responses` + `defaultProviderOptions`
 * baseline lives in `src/providers/strategies/<provider>.strategy.ts`.
 */
export function createProviderFactory(
  id: ProviderId,
  opts: { apiKey?: string; baseURL?: string; headers?: Record<string, string>; authMode?: ProviderAuthMode },
): ProviderFactoryResult {
  const strategy = getProviderStrategy(id);
  if (isConfiguredCustomProvider(id)) {
    // A user-declared endpoint has no PROVIDER_ENDPOINTS entry, no subscription plan and no OAuth path. Its
    // baseURL and key come only from its own config: a caller key (--api-key, MUONROI_API_KEY, a parent
    // session's key) and caller headers are deliberately NOT forwarded, or an official key would reach a
    // third-party host. The strategy loads the key from cfg.apiKeyEnv.
    const factory = strategy.createFactory({});
    factory.providerId = id;
    factory.authModeForModel ??= () => "api-key";
    providerFactoryRegistry.set(id, factory);
    return { id, factory };
  }
  const endpoint = PROVIDER_ENDPOINTS[id];
  const baseURL = resolveFactoryBaseURL(id, opts.baseURL);
  const plan =
    !opts.headers && endpoint.subscription && baseURL?.replace(/\/+$/, "") === endpoint.subscription.apiBase
      ? endpoint.subscription
      : undefined;
  // Host-selected API children retain the parent's billing choice instead of
  // re-entering a saved plan route that has already rejected entitlement.
  const primary = strategy.createFactory({
    ...opts,
    baseURL: plan && opts.authMode === "api-key" ? endpoint.apiBase : baseURL,
  });
  let factory = primary;
  if (plan && opts.authMode !== "api-key" && opts.apiKey && opts.apiKey !== "oauth") {
    const backup = strategy.createFactory({ apiKey: opts.apiKey, baseURL: endpoint.apiBase });
    const fallback = createSubscriptionFallback(id, plan.entitlementError);
    factory = (modelId) => fallback.wrap(primary(modelId), () => backup(modelId));
    factory.authModeForModel = fallback.authModeForModel;
  }
  factory.providerId = id;
  factory.authModeForModel ??= () =>
    opts.headers || (plan && opts.authMode !== "api-key") ? "subscription" : "api-key";
  providerFactoryRegistry.set(id, factory);
  return { id, factory };
}

/**
 * Async variant of createProviderFactory.
 * For OpenAI: loads stored OAuth tokens (auto-refreshing if expiring) and injects
 * them as Authorization / ChatGPT-Account-ID headers so subscription-backed
 * ChatGPT Plus/Pro accounts work without an API key.
 * Falls back to API-key path when no tokens are stored.
 * All other providers: identical to createProviderFactory.
 */
export async function createProviderFactoryAsync(
  id: ProviderId,
  opts: { apiKey?: string; baseURL?: string; authMode?: ProviderAuthMode },
): Promise<ProviderFactoryResult> {
  if (opts.authMode !== "api-key" && !isConfiguredCustomProvider(id)) {
    const { getOAuthProviderConfig } = await import("./auth/registry.js");
    const cfg = await getOAuthProviderConfig(id);
    if (cfg) {
      const tokens = await cfg.loadTokensWithRefresh();
      if (tokens) {
        const headers = cfg.provider.authHeaders(tokens);
        // OAuth subscription tokens are only valid against the provider's OAuth
        // backend (e.g. OpenAI's ChatGPT Codex backend), NOT its API-key
        // endpoint. cfg.baseURL is therefore authoritative and MUST take
        // precedence: callers (index.ts) always pass opts.baseURL = getBaseURL()
        // (the api-key endpoint, e.g. api.openai.com), which would otherwise
        // override the OAuth backend and produce a 401 "Missing scopes:
        // api.responses.write" when the subscription token hits the platform
        // API. Fall back to opts.baseURL only when the OAuth provider declares
        // no dedicated backend (cfg.baseURL undefined).
        //
        // However, a user-specified baseURL in settings (e.g. switching to a
        // different backend after an OAuth provider is killed) MUST override
        // the hardcoded OAuth default. This lets users migrate to a new
        // proxy/backend without modifying source.
        const { loadUserSettings } = await import("../utils/settings.js");
        const userSettings = loadUserSettings();
        const userBaseURL = userSettings?.providers?.[id]?.baseURL;
        const baseURL = userBaseURL ?? cfg.baseURL ?? opts.baseURL;
        const result = createProviderFactory(id, { ...opts, baseURL, headers });
        // Attach provider-level OAuth-only defaults so downstream code can merge them.
        if (cfg.defaultProviderOptions) {
          result.factory.defaultProviderOptions = cfg.defaultProviderOptions;
        }
        if (cfg.unsupportedParams) {
          result.factory.unsupportedParams = cfg.unsupportedParams;
        }
        let apiKey = opts.apiKey && opts.apiKey !== "oauth" ? opts.apiKey : undefined;
        if (!apiKey) {
          try {
            apiKey = await loadKeyForProvider(id);
          } catch (error) {
            logger.file("debug", "cli", `[auth-fallback] no backup key for ${id}: ${(error as Error).message}`);
          }
        }
        if (apiKey) {
          const primary = result.factory;
          // Build the backup privately: registering it would replace subscription as primary.
          const backup = getProviderStrategy(id).createFactory({
            apiKey,
            baseURL: resolveFactoryBaseURL(id, opts.baseURL),
          });
          const fallback = createSubscriptionFallback(id);
          const factory: ProviderFactory = (modelId) =>
            fallback.wrap(primary(modelId), () => backup(modelId), cfg.unsupportedParams);
          if (primary.responses)
            factory.responses = (modelId) =>
              fallback.wrap(
                primary.responses!(modelId),
                () => (backup.responses ? backup.responses(modelId) : backup(modelId)),
                cfg.unsupportedParams,
              );
          factory.providerId = id;
          factory.defaultProviderOptions = primary.defaultProviderOptions;
          // Preserve original budgets until the wrapper selects an endpoint.
          factory.authModeForModel = fallback.authModeForModel;
          providerFactoryRegistry.set(id, factory);
          return { id, factory };
        }
        return result;
      }
    }
  }

  return createProviderFactory(id, opts);
}

/**
 * Test-harness hook: when `globalThis.__muonroiMockModel` is set, swap in a
 * mock LanguageModelV3 and skip the real provider factory entirely. The
 * providerOptions and unsupportedParams branches below run as usual so
 * cost-leak specs can verify the merged shape that streamText receives.
 * See src/agent-harness/mock-model.ts for the install helper.
 */
interface MockRuntimeGlobals {
  __muonroiMockModel?: unknown;
  __muonroiMockUnsupportedParams?: ReadonlyArray<"maxOutputTokens" | "temperature" | "topP">;
  __muonroiMockDefaultProviderOptions?: Record<string, unknown>;
  __muonroiMockModelInfo?: ModelInfo;
}

/**
 * The factory for `modelId`'s OWN provider.
 *
 * Deriving the factory from the model is what makes a cross-wire structurally
 * impossible: callers pass only a model id, so there is no second, independent
 * value that can disagree with it. Previously the factory and the model id
 * travelled separately and every sub-task path (compaction, classify,
 * sub-agents) silently borrowed whatever factory its parent held — measured
 * live 2026-07-16 (session 0c6728ba1a25): model `gpt-5.4` (openai) went out
 * through an `xai` factory, and api.x.ai answered "The model gpt-5.4 does not
 * exist", sending the user hunting a model-name problem that did not exist.
 */
export function factoryForModel(modelId: string): ProviderFactory {
  const providerId = getModelInfo(modelId)?.provider as ProviderId | undefined;
  if (!providerId) {
    throw new Error(`Model "${modelId}" not found in catalog — cannot determine provider.`);
  }
  const factory = providerFactoryRegistry.get(providerId);
  if (!factory) {
    throw new Error(
      `No provider factory for "${providerId}" (model "${modelId}") — that provider is not authenticated this session. ` +
        `Run /login for it, or pick a model from an authenticated provider.`,
    );
  }
  return factory;
}

export function resolveModelRuntime(modelId: string, opts?: ResolveRuntimeOpts): ResolvedModelRuntime {
  // Resolve aliases (e.g. "deepseek-v4-flash") to the provider-native id
  // (e.g. "deepseek-v4-flash") BEFORE invoking the factory.
  // Without this, DeepSeek / xAI reject the request because
  // the alias is not a valid model id on their API.
  const mockGlobals = globalThis as MockRuntimeGlobals;
  const modelInfo = getModelInfo(modelId);
  const canonicalId = modelInfo?.id ?? modelId;
  const providerId = modelInfo?.provider as ProviderId | undefined;
  if (!providerId && !mockGlobals.__muonroiMockModel) {
    throw new Error(`Model "${modelId}" not found in catalog — cannot determine provider.`);
  }

  const userEffort = opts?.reasoningEffort ?? getReasoningEffortForModel(modelId);
  const mockModel = mockGlobals.__muonroiMockModel;

  // Determine the language model + unsupportedParams + provider-level defaults.
  // Test path: mockModel is a MockLanguageModelV3 from ai/test. Overrides for
  // unsupportedParams / defaultProviderOptions simulate OAuth registry state.
  // Prod path: delegate to the per-provider strategy which knows how to
  // route via factory.responses vs factory(modelId).
  let resolved: ResolvedModelRuntime;
  let providerLevelDefaults: Record<string, unknown> | undefined;

  if (mockModel) {
    const mockProviderId = providerId ?? detectProviderForModel(modelId);
    const mockModelInfo =
      modelInfo ?? mockGlobals.__muonroiMockModelInfo ?? ({ id: canonicalId, provider: mockProviderId } as ModelInfo);
    const caps = getProviderCapabilities(mockProviderId);
    const providerOptions = caps.buildProviderOptions({
      model: mockModelInfo,
      reasoningEffort: userEffort,
    });
    resolved = {
      model: mockModel,
      modelId: canonicalId,
      modelInfo: mockModelInfo,
      providerOptions,
      unsupportedParams: mockGlobals.__muonroiMockUnsupportedParams,
    };
    providerLevelDefaults = mockGlobals.__muonroiMockDefaultProviderOptions;
  } else {
    const factory = factoryForModel(canonicalId);
    const strategy = getProviderStrategy(providerId!);
    resolved = strategy.resolve({
      factory,
      modelId: canonicalId,
      modelInfo,
      reasoningEffort: userEffort,
    });
    providerLevelDefaults = factory.defaultProviderOptions;
  }

  resolved.reasoningEffort = userEffort;

  // Merge provider-level defaults from the factory (e.g. OAuth backends inject
  // `instructions` + `store: false` for the ChatGPT Codex API). This keeps
  // backend-specific quirks centralized in src/providers/auth/registry.ts.
  // In the mock path `providerLevelDefaults` is the test-supplied override.
  // OpenAIStrategy.createFactory also seeds `{ store: true }` here on the
  // API-key path (orchestrator policy migrated in G4).
  if (providerLevelDefaults && resolved.modelInfo?.provider) {
    const key = resolved.modelInfo.provider;
    const existingForProvider = (resolved.providerOptions?.[key] as Record<string, unknown> | undefined) ?? {};
    resolved.providerOptions = {
      ...resolved.providerOptions,
      [key]: {
        ...providerLevelDefaults,
        ...existingForProvider,
      },
    };
  }

  // Bước 2 — the metered gate. Wrap the resolved model so every doStream/
  // doGenerate call passes through ONE instrumented point (design §2). Returns a
  // new object (never mutates), meter-only for now (no ceiling enforcement).
  // Universal: a new call site cannot get a model without this factory. Sites
  // that have not migrated a stage are metered as `unattributed` (H8).
  // The gate is also where declared provider rate limits are ENFORCED. Limits
  // travel the same route as `ceiling`: catalog data -> ModelInfo -> GateContext,
  // so no call site names a provider or a number (Zero Hardcode). A model whose
  // catalog entry declares no `rate_limits` gets `undefined` here and is
  // dispatched unpaced — see UNDECLARED_RATE_LIMITS in ./rate-limiter.ts.
  resolved.model = wrapModelWithGate(resolved.model, {
    stage: opts?.stage ?? "unattributed",
    modelId: resolved.modelId,
    sessionId: opts?.sessionId,
    ceiling: ceilingForCall(resolved.modelInfo),
    providerId: resolved.modelInfo?.provider,
    // A MOCK model issues no network request, so there is no account budget to
    // protect and pacing it would only make tests sleep against a real 60s
    // window (and, worse, block on a concurrency slot held by a stream a test
    // never drains). Metering still runs on the mock path — only enforcement of
    // someone else's rate limit is skipped, because that limit cannot be reached.
    rateLimits: mockModel ? undefined : effectiveRateLimits(resolved.modelInfo),
    // The 429 backstop (wait-out + machine-wide cooldown) applies to EVERY real
    // provider, declared limits or not — the provider is the judge of its own
    // budget. Off for the mock for the same reason as `rateLimits` above.
    providerBackpressure: !mockModel,
  });

  // P0-5b — provider-boundary output guard. StepFun emits its native
  // `<tool_call>` markup as plain-text content on any request with no tool
  // schemas (measured 2026-09-04, SELF-IMPROVEMENT-PLAN §4.1), which reaches the
  // user as the final answer on `forcedFinalize`, stall-rescue and the chitchat
  // continuation. Armed by the capability layer (never by a provider-id compare
  // here) and a no-op for every model without the quirk. Applied AFTER the
  // metered gate so it still guards when `MUONROI_GATE=0` disables metering.
  const _markupProvider = resolved.modelInfo?.provider ?? providerId;
  resolved.model = wrapModelWithToolMarkupGuard(resolved.model, {
    enabled: _markupProvider
      ? getProviderCapabilities(_markupProvider).emitsNativeToolCallMarkup(resolved.modelInfo)
      : false,
    modelId: resolved.modelId,
    sessionId: opts?.sessionId,
  });

  // Provider-boundary fold: EVERY provider rejects or degrades on a system message
  // that follows user/assistant turns. Applied outermost so no call path (sub-agent
  // step 0, follow-ups, reminders pushed after prepareStep) can bypass it. Idempotent.
  //
  // Same outermost point carries the provider's prompt-cache affinity headers
  // (capability seam `cacheAffinity`, e.g. xai `x-grok-conv-id`), so every call
  // this model makes — main turn, worker steps, follow-ups, forced finalize,
  // council, compaction, title — is routed to one cache without a per-call-site
  // edit. A header the caller sets explicitly wins.
  const affinityProvider = resolved.modelInfo?.provider ?? providerId;
  const affinityHeaders = affinityProvider
    ? getProviderCapabilities(affinityProvider).cacheAffinity({
        sessionKey: computePromptCacheKey(opts?.cacheSessionId ?? opts?.sessionId),
        model: resolved.modelInfo,
      })?.headers
    : undefined;
  if (resolved.model) {
    resolved.model = wrapLanguageModel({
      model: resolved.model,
      middleware: {
        specificationVersion: "v3",
        transformParams: async ({ params }) => ({
          ...params,
          prompt: foldProviderSystemMessages(params.prompt),
          ...(affinityHeaders ? { headers: { ...affinityHeaders, ...params.headers } } : {}),
        }),
      },
    });
  }

  return resolved;
}

/**
 * F1: derive a stable OpenAI prompt-cache key from the session id.
 *
 * The AI SDK's agentic streamText loop sends one OpenAI call per tool round.
 * Without a stable `promptCacheKey`, OpenAI auto-hashes prompt content — so
 * the moment any later message changes (which always happens between rounds),
 * the cache is busted. Hashing session.id gives every round in the same
 * session the same key, so the unchanging system + early-message prefix
 * keeps hitting the cache. Cache TTL is short (minutes) but covers a turn.
 *
 * Returns undefined when there is no session id (e.g. headless one-shot
 * requests with no persistence) — callers must skip setting the field.
 */
export function computePromptCacheKey(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

/**
 * G3: Build providerOptions with full per-turn context (e.g. sessionId for
 * openai.promptCacheKey). Called by orchestrator per-turn instead of at
 * resolve time, because sessionId isn't known when the model is first
 * resolved. Merges:
 *   1. Capability output (anthropic.thinking, openai/xai reasoningEffort,
 *      openai.promptCacheKey) — driven by `caps.buildProviderOptions`.
 *   2. Factory-level provider defaults (e.g. OAuth `store: false` for
 *      ChatGPT Codex backend) — same merge precedence as resolveModelRuntime.
 *
 * The merge order mirrors resolveModelRuntime: provider-level defaults are
 * applied UNDER capability output (`...defaults, ...capabilityKeys`) so
 * capability values win on conflict.
 *
 * Returns undefined when neither source produced options.
 */
export function buildTurnProviderOptions(
  runtime: ResolvedModelRuntime,
  ctx: { sessionId?: string },
): Record<string, unknown> | undefined {
  const provider = runtime.modelInfo?.provider as ProviderId | undefined;
  if (!provider)
    throw new Error(`Cannot build provider options — model "${runtime.modelId}" has no provider in catalog.`);
  const caps = getProviderCapabilities(provider);
  const userEffort = runtime.reasoningEffort ?? getReasoningEffortForModel(runtime.modelId);
  const fromCaps = caps.buildProviderOptions({
    model: runtime.modelInfo,
    sessionId: ctx.sessionId,
    reasoningEffort: userEffort,
  });

  // No factory-level defaults captured on ResolvedModelRuntime — at resolve
  // time those were already merged into `runtime.providerOptions`. To preserve
  // them per-turn we re-merge over the capability output using the resolved
  // values as the baseline for the same provider key.
  let merged: Record<string, unknown> | undefined = fromCaps;
  if (provider && runtime.providerOptions) {
    const resolved = runtime.providerOptions as Record<string, unknown>;
    const resolvedForProvider = resolved[provider] as Record<string, unknown> | undefined;
    const capsForProvider = (fromCaps?.[provider] as Record<string, unknown> | undefined) ?? undefined;
    if (resolvedForProvider || capsForProvider) {
      merged = {
        ...resolved,
        ...fromCaps,
        [provider]: {
          ...(resolvedForProvider ?? {}),
          ...(capsForProvider ?? {}),
        },
      };
    } else {
      merged = { ...resolved, ...fromCaps };
    }
  }

  return merged;
}

/**
 * Returns true when a top-level streamText param should be omitted because
 * either (a) the model catalog explicitly marks it unsupported, or (b) the
 * OAuth provider registry attached `unsupportedParams` to the factory
 * (e.g. ChatGPT Codex rejects `max_output_tokens` with HTTP 400 — see G1).
 *
 * Centralizes the dropParam test so the orchestrator's sub-agent path,
 * top-level path, and cost-leak specs cannot drift apart.
 */
export function shouldDropParam(
  runtime: ResolvedModelRuntime,
  param: "maxOutputTokens" | "temperature" | "topP",
): boolean {
  // Delegate the model-side rule to the provider capability layer:
  //   - acceptsParam("maxOutputTokens") mirrors supportsMaxOutputTokens.
  //   - acceptsParam("temperature"/"topP") returns false for reasoning models
  //     (OpenAI Responses API emits a warning and silently ignores them; we
  //     drop at the source so no future strict-mode provider hard-errors).
  // See ProviderCapabilities in src/providers/capabilities.ts.
  const provider = runtime.modelInfo?.provider;
  if (!provider) {
    return runtime.unsupportedParams?.includes(param) ?? false;
  }
  const caps = getProviderCapabilities(provider as ProviderId);
  if (!caps.acceptsParam(param, runtime.modelInfo)) {
    return true;
  }
  return runtime.unsupportedParams?.includes(param) ?? false;
}

/**
 * Resolve the `temperature` spread for a streamText/generateText call.
 *
 * Returns `{}` (omit the param) when the model does not accept temperature
 * (reasoning models, OAuth `unsupportedParams`), `{ temperature: <fixed> }`
 * when the catalog pins a `fixed_temperature` (e.g. Moonshot/Kimi via
 * opencode-go reject any value but `1` with "invalid temperature: only 1 is
 * allowed for this model"), otherwise `{ temperature: <desired> }`.
 *
 * Every orchestrator call site that sets a temperature MUST go through this
 * helper — inlining `temperature: 0.7` is what made every Kimi tool-loop turn
 * fail wholesale (mirrors `resolveTemperature` used in src/council/llm.ts).
 */
export function resolveTemperatureParam(runtime: ResolvedModelRuntime, desired: number): { temperature?: number } {
  if (shouldDropParam(runtime, "temperature")) return {};
  const fixed = runtime.modelInfo?.fixedTemperature;
  if (typeof fixed === "number") return { temperature: fixed };
  return { temperature: desired };
}

/**
 * Resolve the `maxOutputTokens` spread for a streamText/generateText call —
 * the output-budget twin of `resolveTemperatureParam`.
 *
 * Returns `{}` when the param must be omitted (OAuth `unsupportedParams`, e.g.
 * ChatGPT Codex 400s on `max_output_tokens`; or a catalog
 * `supports_max_output_tokens: false`). Otherwise defers the VALUE to
 * `resolveMaxOutputTokens` in ../providers/capabilities.ts, which treats
 * `desired` as a visible-output budget and widens it to the model's declared
 * ceiling on a reasoning model — where `max_tokens` is shared with the thinking
 * block and a too-small budget yields a silent EMPTY completion.
 *
 * `desired` stays meaningful: it is what a non-reasoning model receives
 * verbatim, and it still wins when it exceeds the declared ceiling.
 */
export function resolveMaxOutputTokensParam(
  runtime: ResolvedModelRuntime,
  desired: number,
): { maxOutputTokens?: number } {
  if (shouldDropParam(runtime, "maxOutputTokens")) return {};
  const resolved = resolveMaxOutputTokens(runtime.modelInfo?.provider ?? "", runtime.modelInfo, desired);
  return resolved === undefined ? {} : { maxOutputTokens: resolved };
}

export function detectProviderForModel(modelId: string): ProviderId {
  const info = getModelInfo(modelId);
  if (info?.provider) {
    return info.provider as ProviderId;
  }
  // A configured custom provider's id with no row (undeclared model, failed discovery) belongs to that
  // provider: the official prefix heuristics below would name an official one ("deepseek-proxy/..." → deepseek).
  const custom = splitCustomModelId(modelId);
  if (custom) return custom.name as ProviderId;
  // Prefix-based fallback for models not in the static catalog
  const id = modelId.toLowerCase();
  if (id.startsWith("deepseek")) return "deepseek";
  if (id.startsWith("gpt-") || id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4")) return "openai";
  if (id.startsWith("grok")) return "xai";
  if (id.includes("glm") || id.startsWith("z-ai") || id.startsWith("zai")) return "zai";
  if (id.startsWith("opencode")) return "opencode-go";
  if (id.startsWith("llama") || id.startsWith("mistral") || id.startsWith("phi-")) return "ollama";
  if (id.startsWith("claude")) return "anthropic";
  throw new Error(
    `Cannot detect provider for model "${modelId}" — not in catalog and no prefix match. Add it to the model catalog API.`,
  );
}

export function requireRuntimeProvider(runtime: ResolvedModelRuntime): ProviderId {
  const p = runtime.modelInfo?.provider;
  if (!p) throw new Error(`Model "${runtime.modelId}" has no provider in catalog.`);
  return p as ProviderId;
}

/**
 * The model's catalog `rate_limits` with the account's
 * `settings.rateLimitOverrides` applied (provider entry, then model entry).
 * Limits are per account tier, so the catalog value is a default, not a fact
 * about every account.
 */
export function effectiveRateLimits(
  modelInfo: Pick<ModelInfo, "id" | "provider" | "rateLimits"> | undefined,
  overrides: Record<string, RateLimitOverride> | undefined = loadUserSettings().rateLimitOverrides,
): ModelRateLimits | undefined {
  if (!modelInfo) return undefined;
  const layers = [modelInfo.provider ? overrides?.[modelInfo.provider] : undefined, overrides?.[modelInfo.id]].filter(
    (o): o is RateLimitOverride => !!o && typeof o === "object",
  );
  if (layers.length === 0) return modelInfo.rateLimits;
  const out: ModelRateLimits = { ...modelInfo.rateLimits };
  const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  for (const o of layers) {
    if (valid(o.concurrency)) out.concurrency = o.concurrency;
    if (valid(o.requests_per_minute)) out.requestsPerMinute = o.requests_per_minute;
    if (valid(o.tokens_per_minute)) out.tokensPerMinute = o.tokens_per_minute;
  }
  return out;
}
