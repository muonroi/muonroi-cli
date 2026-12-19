import { isProviderDefaultApiBase } from "../providers/endpoints.js";
import { createProviderFactory } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import type { AgentOptions, LegacyProvider } from "./agent-options";

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

/**
 * Create a provider factory for the given provider ID using the shared runtime module.
 */
export function createProvider(
  providerId: ProviderId,
  apiKey: string,
  baseURL?: string,
  authMode?: AgentOptions["authMode"],
): LegacyProvider {
  return createProviderFactory(providerId, { apiKey, baseURL, authMode }).factory;
}

/**
 * True iff `url` equals the default apiBase of ANY registered provider.
 * Used to detect stale carryover of one provider's default URL into another
 * provider's factory after a /model switch (see setModel + setApiKey).
 *
 * Delegates to the endpoints module so the rule has one definition — it also
 * gates the user-override precedence in `resolveFactoryBaseURL`, and the two
 * drifting apart would silently re-break custom gateways.
 */
export const isAnyProviderApiBase = isProviderDefaultApiBase;
