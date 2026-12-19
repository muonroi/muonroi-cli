// One job: resolve the provider a user turn runs on for its routed model —
// re-detect it when the router picked another provider's model (API key or
// OAuth), and fall back to a non-disabled provider when that one is
// unreachable or disabled (the orchestrator refuses the substitution instead).
// Moved from MessageProcessor.run (message-processor.ts) unchanged.

import { breadcrumb } from "../council/crash-breadcrumb.js";
import { loadKeyForProvider } from "../providers/keychain.js";
import { detectProviderForModel } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import { logger } from "../utils/logger.js";
import { isProviderDisabled } from "../utils/settings";
import type { LegacyProvider } from "./agent-options";
import type { TurnEnv } from "./turn-prep-env.js";

/** The provider for the turn and the model it runs (a fallback rewrites the model). */
export async function resolveTurnProvider(
  env: TurnEnv,
  turnModelId: string,
  orchestratorOnly: boolean,
): Promise<{ turnModelId: string; turnProvider: LegacyProvider }> {
  const { deps, sessionIdForBreadcrumbs: _sessionIdForBreadcrumbs } = env;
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
              logger.debug("orchestrator", "[message-processor] OAuth token refresh failed for re-detected provider", {
                providerId: turnProviderId,
                error: err instanceof Error ? err.message : String(err),
              });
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
  return { turnModelId, turnProvider };
}
