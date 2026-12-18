/**
 * src/providers/keychain.ts
 *
 * Per-provider key store. Backed by the env-store (`.env` file + process.env +
 * Windows registry mirror) — the OS keychain (keytar) has been removed.
 *
 * Source of truth: `process.env[ENV_BY_PROVIDER[provider]]`. Writes go through
 * the env-store; reads come straight from process.env.
 * Exception: ollama is keyless by default.
 */

import { logger } from "../utils/logger.js";
import { redactor } from "../utils/redactor.js";
import { isOAuthCapableProvider } from "./auth/oauth-capable.js";
import { getCustomProvider } from "./custom/config.js";
import { loadKeyForCustomProvider } from "./custom/keys.js";
import { clearEnvVar, persistEnvVar, readCliStoredEnvValue } from "./env-store.js";
import type { ProviderId } from "./types.js";
import { ALL_PROVIDER_IDS } from "./types.js";

function normalizeKeychainProvider(p: string): ProviderId | null {
  const lower = p.toLowerCase();
  if ((ALL_PROVIDER_IDS as readonly string[]).includes(lower)) return lower as ProviderId;
  return null;
}

export const ENV_BY_PROVIDER: Record<ProviderId, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  xai: "XAI_API_KEY",
  ollama: "OLLAMA_API_KEY",
  zai: "ZAI_API_KEY",
  "opencode-go": "OPENCODE_GO_API_KEY",
  stepfun: "STEPFUN_API_KEY",
};

/**
 * Thrown when no API key can be found for a provider.
 */
export class ProviderKeyMissingError extends Error {
  constructor(public readonly provider: ProviderId) {
    super(`No API key found for provider '${provider}'.`);
    this.name = "ProviderKeyMissingError";
  }
}

/**
 * Providers that store an API key (all except keyless ollama). Derived from
 * `ALL_PROVIDER_IDS`; preserves the original ordering.
 */
export const KEYCHAIN_PROVIDER_IDS: readonly ProviderId[] = ALL_PROVIDER_IDS.filter((p) => p !== "ollama");

/**
 * Store a provider API key in the OS environment (via the env-store: `.env`
 * file + process.env + Windows registry mirror). Returns true on success.
 */
export async function setKeyForProvider(provider: string | ProviderId, key: string): Promise<boolean> {
  const norm = normalizeKeychainProvider(provider as string) ?? (provider as ProviderId);
  if (!key || key.length < 20) {
    throw new Error(`Key for '${provider}' is too short (< 20 chars).`);
  }
  persistEnvVar(ENV_BY_PROVIDER[norm], key);
  // Retain subscription tokens: the API key is a backup, not an implicit logout.
  return true;
}

/**
 * Delete a stored key from the env-store. Returns true if a key was present.
 */
export async function deleteKeyForProvider(provider: string | ProviderId): Promise<boolean> {
  const norm = normalizeKeychainProvider(provider as string) ?? (provider as ProviderId);
  const had = !!process.env[ENV_BY_PROVIDER[norm]];
  clearEnvVar(ENV_BY_PROVIDER[norm]);
  return had;
}

/** Where a provider API key came from. */
export type KeySource = "cli-store" | "env";

interface KeyInspection {
  provider: ProviderId;
  envName: string;
  key: string;
  source: KeySource;
  /** True when an ambient env key is ignored because the provider has a subscription login. */
  ignored: boolean;
}

/** Providers whose ignored ambient key was already logged this process. */
const loggedIgnoredAmbient = new Set<ProviderId>();

/**
 * How long a POSITIVE login probe is reused. Only `true` is cached: a stale
 * "no login" would bake the wrong answer into a factory rebuilt right after a
 * login, while a stale "login" only keeps an ambient key ignored a little
 * longer (the safe direction).
 */
const LOGIN_PROBE_TTL_MS = 2000;
const loginProbeCache = new Map<ProviderId, number>();
const warnedUnreadableLogin = new Set<ProviderId>();

/**
 * True when a subscription (OAuth) login may exist for `provider`.
 *
 * FAIL-CLOSED for providers that CAN have a login (static list — see
 * auth/oauth-capable.ts): the policy exists so an ambient key can never silently
 * take over for a subscription user, so every doubt reads as "login exists".
 * Only a token file that is definitely absent (ENOENT) means "no login" —
 * headless/CI users without a token file are unaffected. Independent of the
 * OAuth registry (a module that failed to load must not drop the login) and of
 * the token CONTENTS (a corrupt / half-written / locked file is still a login).
 * Providers that can never have a login keep env-var support even when the auth
 * dir is broken (R40).
 *
 * Callers that decide the PRIMARY credential (startup resolution, the
 * orchestrator's auth init) use this too, not "did the tokens parse".
 */
export async function providerHasSubscriptionLogin(provider: ProviderId): Promise<boolean> {
  const hitAt = loginProbeCache.get(provider);
  if (hitAt !== undefined && Date.now() - hitAt < LOGIN_PROBE_TTL_MS) return true;
  const capable = isOAuthCapableProvider(provider);
  let value: boolean;
  try {
    const { tokenFileState } = await import("./auth/token-store.js");
    const state = await tokenFileState(provider);
    value = state === "present" || (state === "unreadable" && capable);
    if (state === "unreadable" && capable && !warnedUnreadableLogin.has(provider)) {
      warnedUnreadableLogin.add(provider);
      logger.warn("cli", "subscription token file unreadable — treating the provider as logged in", { provider });
    }
  } catch (err) {
    value = capable;
    if (capable && !warnedUnreadableLogin.has(provider)) {
      warnedUnreadableLogin.add(provider);
      logger.warn("cli", "subscription-login probe failed — treating the provider as logged in", {
        provider,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (value) loginProbeCache.set(provider, Date.now());
  return value;
}

/** Providers (API-key capable) with a subscription login on this machine. */
export async function listSubscriptionLogins(): Promise<ProviderId[]> {
  const out: ProviderId[] = [];
  for (const p of ALL_PROVIDER_IDS) {
    if (await providerHasSubscriptionLogin(p)) out.push(p);
  }
  return out;
}

/**
 * Policy (F0): a subscription login is primary; an API key is a secondary path
 * the user opts into by having the CLI store it (wizard / `keys set`). An
 * ambient process/User-scope env var is never an opt-in, so for a provider
 * with a subscription login it is ignored — never primary, never a silent
 * backup. Providers without a subscription login keep env-var support.
 *
 * "CLI-stored" = the value in process.env equals what the CLI wrote to its own
 * `.env` store (this also covers the Windows registry mirror and a child that
 * inherited the value). When process.env holds a DIFFERENT (ambient) value for a
 * provider with a login, the explicitly stored key — if any — is used instead.
 * Stateless apart from a short probe cache, so detached children apply the
 * same rule.
 */
async function inspectProviderKey(provider: ProviderId): Promise<KeyInspection | null> {
  const envName = ENV_BY_PROVIDER[provider];
  const key = process.env[envName];
  if (!key || key.length < 20) return null;
  const stored = readCliStoredEnvValue(envName);
  if (stored === key) return { provider, envName, key, source: "cli-store", ignored: false };
  if (!(await providerHasSubscriptionLogin(provider))) return { provider, envName, key, source: "env", ignored: false };
  if (stored && stored.length >= 20) return { provider, envName, key: stored, source: "cli-store", ignored: false };
  if (!loggedIgnoredAmbient.has(provider)) {
    loggedIgnoredAmbient.add(provider);
    logger.debug("cli", `ambient ${envName} ignored: ${provider} has a subscription login (value not logged)`, {
      provider,
      envName,
    });
  }
  return { provider, envName, key, source: "env", ignored: true };
}

/**
 * List provider IDs that currently have a usable API key (ambient keys that
 * the subscription policy ignores are not listed — see {@link listIgnoredAmbientKeys}).
 */
export async function listStoredProviders(): Promise<ProviderId[]> {
  const out: ProviderId[] = [];
  for (const p of KEYCHAIN_PROVIDER_IDS) {
    const k = await inspectProviderKey(p);
    if (k && !k.ignored) out.push(p);
  }
  return out;
}

/** Every provider that has an API key in the environment, with its source and whether it is in use. */
export async function listKeySources(): Promise<Array<{ provider: ProviderId; source: KeySource; active: boolean }>> {
  const out: Array<{ provider: ProviderId; source: KeySource; active: boolean }> = [];
  for (const p of KEYCHAIN_PROVIDER_IDS) {
    const k = await inspectProviderKey(p);
    if (k) out.push({ provider: p, source: k.source, active: !k.ignored });
  }
  return out;
}

/** Ambient env keys present but ignored because the provider has a subscription login. */
export async function listIgnoredAmbientKeys(): Promise<Array<{ provider: ProviderId; envName: string }>> {
  const out: Array<{ provider: ProviderId; envName: string }> = [];
  for (const p of KEYCHAIN_PROVIDER_IDS) {
    const k = await inspectProviderKey(p);
    if (k?.ignored) out.push({ provider: p, envName: k.envName });
  }
  return out;
}

/** One visible line per ignored ambient key (for `keys list` / doctor). Never contains the key value. */
export async function describeIgnoredAmbientKeys(): Promise<string[]> {
  return (await listIgnoredAmbientKeys()).map(
    ({ provider, envName }) =>
      `${envName} in your environment is ignored; subscription login is primary. Opt in with \`muonroi-cli keys set ${provider}\`.`,
  );
}

/**
 * Load the API key for a given provider (CLI store, or env var for providers
 * without a subscription login — see the policy on {@link inspectProviderKey}).
 * Ollama returns '' when no key is found (keyless).
 *
 * @throws {ProviderKeyMissingError} when no usable key found for non-ollama providers.
 */
export async function loadKeyForProvider(provider: ProviderId | (string & {})): Promise<string> {
  if (!(ALL_PROVIDER_IDS as readonly string[]).includes(provider)) {
    // A user-declared provider: its own env var, no subscription policy, no length minimum.
    const custom = getCustomProvider(provider);
    if (custom) return loadKeyForCustomProvider(custom);
    throw new ProviderKeyMissingError(provider as ProviderId);
  }
  const builtin = provider as ProviderId;
  const found = await inspectProviderKey(builtin);
  if (found && !found.ignored) {
    redactor.enrollSecret(found.key);
    return found.key;
  }

  // Ollama may be keyless
  if (builtin === "ollama") return "";

  throw new ProviderKeyMissingError(builtin);
}

/**
 * Return the list of providers that currently have credentials available —
 * either an env API key or a stored OAuth token. `ollama` is always included
 * because it is keyless. Order is stable for UI rendering.
 */
export async function getConfiguredProviders(): Promise<ProviderId[]> {
  const order: readonly ProviderId[] = ALL_PROVIDER_IDS;
  const stored = new Set(await listStoredProviders());

  // OAuth-authenticated providers (no API key, but tokens stored via `keys
  // login`) need to count as configured — otherwise the model picker silently
  // hides them. Source the eligible provider list from the OAuth registry so
  // adding a new OAuth provider in registry.ts automatically wires it up here.
  const oauthAuthenticated = new Set<ProviderId>();
  try {
    const { listOAuthProviderIds } = await import("./auth/registry.js");
    const { loadTokens } = await import("./auth/token-store.js");
    for (const p of await listOAuthProviderIds()) {
      const t = await loadTokens(p).catch((err: unknown) => {
        logger.debug("cli", "OAuth token probe failed", {
          provider: p,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });
      if (t?.accessToken) oauthAuthenticated.add(p);
    }
  } catch (err) {
    // Registry/token-store unreadable — fall through with API-key providers only,
    // but say so: otherwise OAuth-only providers vanish from the list silently.
    logger.warn("cli", "provider listing: OAuth registry/token-store unreadable — OAuth providers omitted", {
      oauthFoundBeforeFailure: [...oauthAuthenticated],
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const configured: ProviderId[] = [];
  for (const p of order) {
    if (p === "ollama" || stored.has(p) || oauthAuthenticated.has(p)) {
      configured.push(p);
    }
  }
  return configured;
}

/**
 * Load OAuth tokens for a provider with auto-refresh.
 * Returns null if no OAuth tokens are stored for that provider.
 * This is a thin helper over token-store + openai-oauth; exported here so
 * higher-level code (CLI, adapter) has a single import point.
 */
export async function getOAuthTokens(provider: ProviderId): Promise<import("./auth/types.js").OAuthTokens | null> {
  if (provider !== "openai") return null; // only openai supported in Phase 18
  try {
    const { loadTokensWithRefresh } = await import("./auth/openai-oauth.js");
    return await loadTokensWithRefresh("openai");
  } catch (err) {
    logger.warn("cli", "getOAuthTokens: OpenAI token load failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Find the first provider with an available API key.
 * Checks in priority order: anthropic, openai, deepseek, ollama.
 * Returns null if no provider has a key (unlikely — ollama is keyless fallback).
 */
export async function firstAvailableProvider(): Promise<ProviderId | null> {
  // firstAvailableProvider intentionally excludes xai: priority list for legacy
  // fallback paths that pre-date xai integration. Derived from ALL_PROVIDER_IDS
  // to keep ordering in sync if new providers are added.
  const order: readonly ProviderId[] = ALL_PROVIDER_IDS.filter((p) => p !== "xai");
  for (const p of order) {
    try {
      await loadKeyForProvider(p);
      return p;
    } catch (err) {
      // No usable key for this provider — try the next one.
      logger.debug("cli", "firstAvailableProvider: provider has no key", {
        provider: p,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return null;
}

/** Minimal shape of the legacy keytar module, loaded best-effort. */
interface LegacyKeytar {
  getPassword(service: string, account: string): Promise<string | null>;
  deletePassword(service: string, account: string): Promise<boolean>;
}

/**
 * One-time migration: move any legacy API keys — OS keychain (keytar) or
 * `settings.json` (`providers.<p>.apiKey`) — into the env-store, then remove
 * the legacy copies. Best-effort, idempotent, and never throws. Guarded by
 * `settings.keysMigratedToEnv`. Runs once at startup before key resolution.
 */
export async function migrateLegacyKeysToEnv(): Promise<void> {
  let settingsMod: typeof import("../utils/settings.js");
  try {
    settingsMod = await import("../utils/settings.js");
  } catch (err) {
    if (process.env.MUONROI_DEBUG_ENVSTORE) {
      console.error(`[keychain] migration: settings unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  let settings: import("../utils/settings.js").UserSettings;
  try {
    settings = settingsMod.loadUserSettings();
  } catch (err) {
    logger.warn("cli", "key migration skipped: user settings unreadable", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (settings.keysMigratedToEnv) return;

  // Legacy keytar reader — the dependency has been removed, so absence is the
  // normal case. The specifier is assembled at runtime so the bundler
  // (`bun build --compile`) does not try to statically resolve the missing
  // module; when keytar isn't installed this import simply throws → null.
  let keytar: LegacyKeytar | null = null;
  try {
    const legacyKeytarSpecifier = ["key", "tar"].join("");
    keytar = (await import(legacyKeytarSpecifier)) as unknown as LegacyKeytar;
  } catch {
    keytar = null;
  }

  const providersPatch = { ...(settings.providers ?? {}) } as Record<string, { apiKey?: string; baseURL?: string }>;
  let providersDirty = false;

  for (const p of KEYCHAIN_PROVIDER_IDS) {
    const envName = ENV_BY_PROVIDER[p];
    if (process.env[envName]) continue; // already in env

    let legacy: string | null = null;
    if (keytar?.getPassword) {
      try {
        legacy = await keytar.getPassword("muonroi-cli", p);
      } catch {
        legacy = null;
      }
    }
    if (!legacy) legacy = providersPatch[p]?.apiKey ?? null;

    if (legacy && legacy.length >= 20) {
      persistEnvVar(envName, legacy);
      if (keytar?.deletePassword) {
        try {
          await keytar.deletePassword("muonroi-cli", p);
        } catch (err) {
          // Best-effort keychain cleanup — the key already moved to the env store.
          logger.debug("cli", "legacy keychain entry delete failed", {
            provider: p,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (providersPatch[p]?.apiKey) {
        delete providersPatch[p].apiKey;
        providersDirty = true;
      }
    }
  }

  const patch: Partial<import("../utils/settings.js").UserSettings> = { keysMigratedToEnv: true };
  // Strip the legacy plaintext main key — it is no longer read (getApiKey is
  // env-only). Passing undefined drops it from the persisted JSON.
  if (settings.apiKey) patch.apiKey = undefined;
  if (providersDirty) patch.providers = providersPatch as import("../utils/settings.js").UserSettings["providers"];
  try {
    settingsMod.saveUserSettings(patch);
  } catch (err) {
    if (process.env.MUONROI_DEBUG_ENVSTORE) {
      console.error(`[keychain] migration: save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
