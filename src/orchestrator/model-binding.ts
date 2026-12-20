/**
 * One job: bind the Agent to a model, provider and key — re-resolving the provider when a
 * model belongs to another one and dropping the previous provider's URL, key and OAuth latch
 * so no request is cross-wired. Session persistence of the choice stays with the caller that
 * owns it (setModel / setMode / setProviderAndKey). Moved from orchestrator.ts (Agent split
 * phase 4).
 */

import { getModelInfo, normalizeModelId } from "../models/registry.js";
import { discoveryFailureHint } from "../providers/custom/discover.js";
import { apiBaseFor } from "../providers/endpoints.js";
import { detectProviderForModel } from "../providers/runtime.js";
import type { ProviderAuthMode } from "../providers/subscription-fallback.js";
import type { ProviderId } from "../providers/types.js";
import type { SessionStore } from "../storage/index.js";
import type { AgentMode, SessionInfo } from "../types/index";
import { getExplicitModelPreference, getModeSpecificModel } from "../utils/settings";
import type { LegacyProvider } from "./agent-options";
import { createProvider, isAnyProviderApiBase } from "./agent-provider-factory.js";
import { type ExecutionRole, selectOrchestratorModel } from "./orchestration-policy.js";
import { setProviderHint } from "./token-counter.js";

/** The Agent's model/provider/credential fields, read and written at call time. */
export interface ModelBindingHost {
  readonly executionRole: ExecutionRole;
  readonly sessionStore: SessionStore | null;
  modelId: string;
  providerId: ProviderId;
  baseURL: string | null;
  apiKey: string | null;
  provider: LegacyProvider | null;
  _oauthInitDone: boolean;
  authMode: ProviderAuthMode | undefined;
  mode: AgentMode;
  session: SessionInfo | null;
  _applyModelId(model: string): void;
  setApiKey(apiKey: string, baseURL?: string): void;
}

/**
 * Point the agent at `model`, re-resolving the provider when the new model
 * belongs to a different one.
 *
 * EVERY path that changes `host.modelId` must go through here. Changing the
 * id alone leaves `providerId` / `provider` / `baseURL` / `apiKey` describing
 * the PREVIOUS provider, so the next turn POSTs the new model to the old
 * provider's endpoint — which rejects it as unknown (session 0c6728ba1a25:
 * `gpt-5.4` sent to api.x.ai → 404 "The model gpt-5.4 does not exist", a
 * wiring bug that reads like a bad model name). `setMode` used to do exactly
 * that; it now calls this too.
 *
 * Session persistence is NOT done here — callers own that, because setMode
 * writes mode+model together.
 */
export function applyModelId(host: ModelBindingHost, model: string): void {
  const requestedModel = normalizeModelId(model);
  if (host.executionRole === "orchestrator" && !getModelInfo(requestedModel)) {
    throw new Error(
      `Unknown orchestrator model "${requestedModel}". Select a catalog model/provider; no implicit model substitution is allowed.${discoveryFailureHint(requestedModel)}`,
    );
  }
  host.modelId =
    host.executionRole === "orchestrator"
      ? selectOrchestratorModel(detectProviderForModel(requestedModel), undefined, undefined, requestedModel).id
      : requestedModel;
  const newProviderId = detectProviderForModel(host.modelId);
  if (newProviderId !== host.providerId) {
    host.providerId = newProviderId;
    setProviderHint(host.providerId);
    // Drop host.baseURL when it points at a DIFFERENT provider's default
    // apiBase — otherwise the rebuilt factory binds the new provider's
    // strategy to the OLD provider's URL, sending requests to the wrong
    // host. Evidence: session 2492d6579b1d — user switched defaultProvider
    // (via UI), host.baseURL was still the old provider's apiBase from
    // startup, the rebuilt strategy factory was created with that stale
    // baseURL, and requests landed at the wrong host which rejected the
    // model id.
    // A custom (non-default) URL is dropped too: a base URL always belongs to
    // ONE provider, so a third-party gateway configured for anthropic is not
    // a valid endpoint for deepseek. Keeping it sent every post-switch request
    // to the gateway with the new provider's key. The new provider's own URL
    // is re-resolved when the factory is rebuilt — `resolveFactoryBaseURL`
    // reads `providers.<id>.baseURL`, and each strategy falls back to its
    // default apiBase — so clearing here loses nothing.
    host.baseURL = null;
    // Provider changed — DEFER factory construction. The current host.apiKey
    // belongs to the PREVIOUS provider (or is the "oauth" OAuth sentinel) and
    // is invalid for the new one. Rebuilding here with it sent provider A's
    // key to provider B → 401 "Authentication Fails, your api key … is
    // invalid" on the next chat, for EVERY TUI provider switch (evidence:
    // routing log routed to "deepseek-v4-flash via deepseek" with a
    // non-deepseek key; and the "oauth" leak in session ff932f8568e8). Clear
    // the stale key, null the provider, and re-arm _initOAuthProvider, which
    // resolves the NEW provider's own key (or OAuth tokens) before the next
    // turn (message-processor calls initOAuthProvider at turn start).
    host.apiKey = null;
    host.provider = null;
    host._oauthInitDone = false;
    host.authMode = undefined;
  }
}

export function setModel(host: ModelBindingHost, model: string): void {
  host._applyModelId(model);
  if (host.sessionStore && host.session) {
    host.sessionStore.setModel(host.session.id, host.modelId);
    host.session = host.sessionStore.getRequiredSession(host.session.id);
  }
}

export function setMode(host: ModelBindingHost, mode: AgentMode): void {
  if (mode !== host.mode) {
    host.mode = mode;
    const modeModel =
      host.executionRole === "orchestrator" ? getExplicitModelPreference(mode)?.modelId : getModeSpecificModel(mode);
    if (modeModel) {
      // Via _applyModelId, NOT a bare `host.modelId = ...`: a mode-specific
      // model can belong to a different provider than the session's, and
      // assigning the id alone would leave provider/baseURL/apiKey pointing at
      // the old one — the cross-wire class in _applyModelId's docstring.
      host._applyModelId(modeModel);
    }
    if (host.sessionStore && host.session) {
      host.sessionStore.setMode(host.session.id, mode);
      host.sessionStore.setModel(host.session.id, host.modelId);
      host.session = host.sessionStore.getRequiredSession(host.session.id);
    }
  }
}

export function setApiKey(host: ModelBindingHost, apiKey: string, baseURL?: string): void {
  host.apiKey = apiKey;
  // Drop baseURL when it points at a DIFFERENT provider's default apiBase
  // (e.g. caller passed the legacy anthropic URL while providerId is
  // deepseek — without this we'd send deepseek requests to
  // api.anthropic.com or similar). User-supplied custom URLs that don't
  // match any known provider's apiBase are preserved as real overrides.
  const stale = isAnyProviderApiBase(baseURL) && baseURL !== apiBaseFor(host.providerId);
  const effectiveBaseURL = stale ? undefined : baseURL;
  host.baseURL = stale ? null : baseURL || null;
  host.provider = createProvider(host.providerId, apiKey, effectiveBaseURL, host.authMode);
}

export function setProviderAndKey(
  host: ModelBindingHost,
  providerId: ProviderId,
  apiKey: string,
  baseURL?: string,
): void {
  if (host.executionRole === "orchestrator") host._applyModelId(selectOrchestratorModel(providerId).id);
  host.providerId = providerId;
  setProviderHint(host.providerId);
  host.setApiKey(apiKey, baseURL);
  if (host.sessionStore && host.session) host.sessionStore.setModel(host.session.id, host.modelId);
}
