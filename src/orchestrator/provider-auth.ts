/**
 * Provider authentication of an Agent (moved from orchestrator.ts, Agent split phase 2):
 * the missing-key guard and the one-shot OAuth / policy-key resolution.
 *
 * The auth state stays on the Agent (tests read and write provider, apiKey, baseURL
 * and _oauthInitDone directly); these functions reach it through `ProviderAuthHost`,
 * an accessor object the Agent builds over its own fields on every call.
 */

import { isOAuthCapableProvider } from "../providers/auth/oauth-capable.js";
import { getCustomProvider } from "../providers/custom/config.js";
import { apiBaseFor } from "../providers/endpoints.js";
import { loadKeyForProvider, providerHasSubscriptionLogin } from "../providers/keychain.js";
import { createProviderFactoryAsync } from "../providers/runtime.js";
import type { ProviderAuthMode } from "../providers/subscription-fallback.js";
import { ALL_PROVIDER_IDS, type ProviderId } from "../providers/types.js";
import { logger } from "../utils/logger.js";
import type { LegacyProvider } from "./agent-options";
import { createProvider, isAnyProviderApiBase } from "./agent-provider-factory.js";

/** Live get/set view of the Agent's auth fields. */
export interface ProviderAuthHost {
  readonly providerId: ProviderId;
  apiKey: string | null;
  baseURL: string | null;
  provider: LegacyProvider | null;
  readonly authMode: ProviderAuthMode | undefined;
  _oauthInitDone: boolean;
  _subscriptionLoginUnloadable: boolean;
}

export function requireAuthedProvider(host: ProviderAuthHost): LegacyProvider {
  if (!host.provider) {
    if (host._subscriptionLoginUnloadable) {
      throw new Error(
        `API key required. The ${host.providerId} subscription login could not be loaded (its token file is unreadable or expired); ` +
          `run \`muonroi-cli keys login ${host.providerId}\` to sign in again, or add an API key.`,
      );
    }
    // A custom provider's key lives only in its own variable; /providers K stores official keys.
    const custom = (ALL_PROVIDER_IDS as readonly string[]).includes(host.providerId)
      ? undefined
      : getCustomProvider(host.providerId);
    if (custom) {
      throw new Error(
        `API key required. Custom provider '${custom.name}' reads its key from the ${custom.apiKeyEnv} environment variable, ` +
          `which is not set; press K on its row in /providers, or set the variable (e.g. in ~/.muonroi-cli/.env).`,
      );
    }
    throw new Error("API key required. Add an API key to continue.");
  }

  return host.provider;
}

/**
 * One-shot async init: upgrades the OpenAI provider to use OAuth tokens when
 * stored tokens are available and no explicit API key was supplied by the user.
 * Called at the start of processMessage so the first real LLM call benefits
 * from OAuth without requiring a sync constructor change.
 *
 * Idempotent: skips on second call and for non-OpenAI providers.
 * Fail-closed (F0): a subscription-token check that throws is rethrown (and the
 * one-shot latch re-armed); a login whose tokens will not load, or a sentinel /
 * deferred switch with no policy-approved key, leaves `provider` null so the
 * turn fails locally with the missing-key error instead of sending a held or
 * sentinel key.
 */
export async function initOAuthProvider(host: ProviderAuthHost): Promise<void> {
  if (host._oauthInitDone) return;
  host._oauthInitDone = true;
  if (host.authMode === "api-key") return;
  host._subscriptionLoginUnloadable = false;

  // Re-resolve auth for the CURRENT provider. Runs when either:
  //  (a) no explicit API key / the "oauth" sentinel is held — OAuth may
  //      apply (the boot wizard in src/index.ts uses the literal "oauth" to
  //      mean "no key but OAuth tokens exist"); OR
  //  (b) setModel deferred provider construction on a provider switch
  //      (host.provider === null) — the PREVIOUS provider's key was cleared
  //      and must be re-resolved from the NEW provider's own credentials.
  const providerDeferred = host.provider === null;
  const keyIsSentinelOrEmpty = !host.apiKey || host.apiKey === "oauth";
  // Only the literal sentinel is poisonous on the wire; an EMPTY key may belong
  // to a keyless provider (ollama) whose constructor provider must stay.
  const sentinelHeld = host.apiKey === "oauth";

  try {
    const { listOAuthProviderIds, getOAuthProviderConfig } = await import("../providers/auth/registry.js");
    const ids = await listOAuthProviderIds();
    const oauthCapable = ids.includes(host.providerId);

    // Subscription stays primary; a held API key remains a backup.
    let hasOAuthTokens = false;
    if (oauthCapable) {
      try {
        const cfg = await getOAuthProviderConfig(host.providerId);
        const tokens = cfg ? await cfg.loadTokensWithRefresh() : null;
        hasOAuthTokens = !!tokens?.accessToken;
      } catch (error) {
        logger.file("warn", "orchestrator", `[auth] subscription token check failed: ${(error as Error).message}`);
        throw error;
      }
    }

    // Login exists but its tokens would not load (corrupt / half-written /
    // locked token file, or the OAuth module failed to load): the held key
    // was never policy-checked and must not stay primary. Re-resolve it from
    // the policy store; with none, drop the provider so the next call fails
    // loudly instead of authenticating with an ambient key.
    if (
      !hasOAuthTokens &&
      !keyIsSentinelOrEmpty &&
      isOAuthCapableProvider(host.providerId) &&
      (await providerHasSubscriptionLogin(host.providerId))
    ) {
      logger.file(
        "warn",
        "orchestrator",
        `[auth] ${host.providerId}: subscription login present but its tokens did not load; ignoring the held key`,
      );
      const policyKey = await loadKeyForProvider(host.providerId).catch((error: unknown) => {
        logger.file("debug", "orchestrator", `[auth] no policy-approved key: ${(error as Error).message}`);
        return undefined;
      });
      if (policyKey) {
        host.apiKey = policyKey;
        host.provider = createProvider(host.providerId, policyKey, host.baseURL ?? undefined, host.authMode);
      } else {
        host.apiKey = "oauth";
        host.provider = null;
        host._subscriptionLoginUnloadable = true;
      }
      return;
    }

    // Nothing to do only when: no OAuth token, a real key is held, and the
    // provider was not deferred by a model switch.
    if (!hasOAuthTokens && !providerDeferred && !keyIsSentinelOrEmpty) return;

    // OAuth path: inject subscription tokens as Bearer headers. Taken ONLY when
    // a token exists (it overrides a held key). With no token — even for an
    // OAuth-capable provider holding no real key — the API-key path below
    // resolves the policy-approved key: the OAuth branch there built a keyless
    // factory that was also registered for the council and broke every
    // API-key-only user on a provider switch (F0 I1).
    if (oauthCapable && hasOAuthTokens) {
      const effectiveBaseURL =
        host.baseURL &&
        host.baseURL !== (await import("../providers/endpoints.js").then((m) => m.apiBaseFor("anthropic")))
          ? host.baseURL
          : undefined;
      // F0: with a subscription login, the backup key comes ONLY from the
      // policy-checked store (CLI-stored keys). A held host.apiKey may be an
      // ambient MUONROI_API_KEY / env value (e.g. the Telegram Agent) and must
      // never become the silent subscription-fallback backup.
      // (Without tokens, this path is only reached with no real key held, so
      // there is no held key to forward either way.)
      let backupKey: string | undefined;
      if (hasOAuthTokens) {
        backupKey = await loadKeyForProvider(host.providerId).catch((error: unknown) => {
          logger.file("debug", "orchestrator", `[auth] no policy-approved backup key: ${(error as Error).message}`);
          return undefined;
        });
        if (!backupKey) backupKey = undefined;
      }
      const result = await createProviderFactoryAsync(host.providerId, {
        baseURL: effectiveBaseURL ?? undefined,
        apiKey: backupKey,
      });
      if (hasOAuthTokens && !keyIsSentinelOrEmpty) {
        // Drop a held non-policy key so nothing downstream re-uses it.
        host.apiKey = backupKey ?? "oauth";
      }
      if (keyIsSentinelOrEmpty) {
        try {
          host.apiKey = await loadKeyForProvider(host.providerId);
        } catch (error) {
          logger.file("debug", "orchestrator", `[auth] subscription has no backup key: ${(error as Error).message}`);
          host.apiKey = "oauth";
        }
      }
      host.provider = result.factory;
      return;
    }

    // API-key path: resolve THIS provider's own stored key. Reached when the
    // provider isn't OAuth-capable, or when a provider switch deferred
    // construction (we must swap in the NEW provider's key — never reuse the
    // previous provider's, which 401'd on every TUI provider switch). If no
    // key exists for a deferred switch, leave the provider null so
    // requireProvider() surfaces a clear "API key required".
    try {
      const key = await loadKeyForProvider(host.providerId);
      if (key) {
        host.apiKey = key;
        const staleBaseURL = isAnyProviderApiBase(host.baseURL) && host.baseURL !== apiBaseFor(host.providerId);
        if (staleBaseURL) host.baseURL = null;
        host.provider = createProvider(host.providerId, key, host.baseURL ?? undefined, host.authMode);
      } else if (providerDeferred || sentinelHeld) {
        host.provider = null;
        if (sentinelHeld) host.apiKey = null;
      }
    } catch (err) {
      // ProviderKeyMissingError (or keychain failure) — no usable key. For a
      // deferred provider switch, null the provider so the next turn fails
      // loudly ("API key required") instead of 401-ing on a wrong/sentinel
      // key. A held "oauth" sentinel is treated the same way (F0: it must never
      // go out as `Bearer oauth`). For a non-deferred EMPTY-key case, leave the
      // existing provider untouched (fail-open, as before).
      if (providerDeferred || sentinelHeld) {
        // A sentinel ("oauth") or empty key must never reach the wire as
        // `Bearer oauth`: with no policy-approved key the turn fails locally.
        console.error(
          `[orchestrator] no API key for provider '${host.providerId}'${
            providerDeferred ? " after model switch" : ""
          }: ${err instanceof Error ? err.message : String(err)}`,
        );
        host.provider = null;
        if (sentinelHeld) host.apiKey = null;
      }
    }
  } catch (error) {
    host._oauthInitDone = false;
    logger.file(
      "warn",
      "orchestrator",
      `[auth] initialization failed for ${host.providerId}: ${(error as Error).message}`,
    );
    throw error;
  }
}
