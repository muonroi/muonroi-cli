/**
 * src/providers/model-auth.ts
 *
 * Startup credential resolution for "the model the CLI is about to run with".
 * Lives outside src/index.ts so the subscription-first policy it enforces is
 * unit-testable (index.ts is the process entry point).
 */
import { logger } from "../utils/logger.js";
import { loadKeyForProvider, providerHasSubscriptionLogin } from "./keychain.js";
import { detectProviderForModel } from "./runtime.js";

/**
 * Try to find an API key for the model the CLI is about to run with.
 * Resolution: per-provider key through the policy in keychain.ts (CLI-stored,
 * or env for providers without a subscription login). Null when nothing usable.
 */
export async function resolveKeyForModel(modelId: string): Promise<string | null> {
  // Test escape hatch: harness specs that need to assert the API-key modal
  // appearance (api-key.spec.ts) set MUONROI_TEST_NO_KEYCHAIN=1 to suppress
  // the dev machine's real keychain entry from masking the unauthenticated
  // boot path. Honoured ONLY in tests — never read in production flows.
  if (process.env.MUONROI_TEST_NO_KEYCHAIN === "1") return null;
  const provider = detectProviderForModel(modelId);
  try {
    const k = await loadKeyForProvider(provider);
    if (k) return k;
  } catch (err) {
    // No usable key — the caller falls through to the first-run wizard.
    logger.debug("cli", "resolveKeyForModel: no usable key", {
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

/**
 * True when the active model's provider is authenticated via a subscription
 * login (OAuth) instead of an API key. Lets the boot flow skip the first-run
 * wizard for OAuth-only setups.
 *
 * Fail-closed: tokens that load and refresh are the normal proof, but a
 * corrupt / half-written / locked token file (or an OAuth module that failed to
 * load) still means a login EXISTS — answering "no" there would leave an
 * unchecked ambient key as the primary credential.
 */
export async function hasOAuthForModel(modelId: string): Promise<boolean> {
  if (process.env.MUONROI_TEST_NO_KEYCHAIN === "1") return false;
  const provider = detectProviderForModel(modelId);
  try {
    const { getOAuthProviderConfig } = await import("./auth/registry.js");
    const cfg = await getOAuthProviderConfig(provider);
    const tokens = cfg ? await cfg.loadTokensWithRefresh() : null;
    if (tokens?.accessToken) return true;
  } catch (err) {
    logger.warn("cli", "hasOAuthForModel: token load failed — consulting the login probe", {
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return providerHasSubscriptionLogin(provider);
}

/**
 * The credential to start with: with a subscription login the "oauth" sentinel
 * (the runtime injects Bearer headers; a backup key comes only from the policy
 * store), never a held unchecked key such as ambient MUONROI_API_KEY. Without a
 * login, an explicitly configured key (flag / env) wins, else the stored key.
 */
export async function resolveStartupApiKey(
  modelId: string,
  configuredKey: string | undefined,
): Promise<string | undefined> {
  if (await hasOAuthForModel(modelId)) return "oauth";
  if (configuredKey) return configuredKey;
  return (await resolveKeyForModel(modelId)) ?? undefined;
}
