/**
 * `/provider add|list|remove` and `muonroi-cli provider add|list|remove` share this module.
 *
 * Add = validate, probe the endpoint with the candidate key (nothing is stored before the probe
 * passes), store the key in the env-store under a derived `<NAME>_API_KEY`, write the settings
 * entry, then refresh the catalog and the provider factory so the picker sees it without a restart.
 */
import { generateText } from "ai";
import { redactor } from "../../utils/redactor.js";
import {
  loadProjectSettings,
  loadUserSettings,
  type ProjectSettings,
  saveProjectSettings,
  saveUserSettings,
  type UserSettings,
} from "../../utils/settings.js";
import { clearEnvVar, persistEnvVar, readCliStoredEnvValue } from "../env-store.js";
import { createProviderFactory, dropProviderFactory } from "../runtime.js";
import type { ProviderId } from "../types.js";
import { clearDiscoveredModels, getDiscoveredModels, setDiscoveredModels } from "./catalog.js";
import {
  type CustomProviderConfig,
  getCustomProviders,
  reservedKeyEnvReason,
  validateCustomProvider,
} from "./config.js";
import { type DiscoverOptions, listModelsWithKey, redactReason } from "./discover.js";
import { CustomProviderStrategy } from "./strategy.js";

/** What `/provider add` collects before the key: everything but the key and its derived variable. */
export type CustomProviderDraft = Omit<CustomProviderConfig, "apiKeyEnv">;
export type NewCustomProvider = CustomProviderDraft & { apiKey: string };

export interface ProbeResult {
  ok: boolean;
  models?: string[];
  reason?: string;
}

export interface ProbeOptions extends DiscoverOptions {
  /** Deadline of the one-token request. */
  requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
/** The Responses API rejects `max_output_tokens` below 16; chat and messages accept 1. */
const RESPONSES_MIN_OUTPUT_TOKENS = 16;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** How many `/models` ids a `discover` probe tries before giving up (the first may be an embedding model). */
const MAX_PROBE_MODELS = 3;

type StoredEntry = NonNullable<UserSettings["customProviders"]>[string];

/** `kimi` → `KIMI_API_KEY`, `my-proxy` → `MY_PROXY_API_KEY`. */
export function deriveApiKeyEnv(name: string): string {
  return `${name.toUpperCase().replace(/-/g, "_")}_API_KEY`;
}

/**
 * A key goes into an HTTP header. Control characters make the SDK throw a header-validation error that
 * quotes the raw value, so refuse them here, before any request, with a message that never echoes the key.
 */
export function customProviderKeyError(key: string): string | undefined {
  if (!key) return "API key is empty";
  if (CONTROL_CHARS.test(key)) return "API key contains control characters (line breaks, tabs, ...); paste it again";
  return undefined;
}

function storedEntry(cfg: Omit<CustomProviderConfig, "name">): StoredEntry {
  return {
    protocol: cfg.protocol,
    baseURL: cfg.baseURL,
    apiKeyEnv: cfg.apiKeyEnv,
    models: cfg.models,
    ...(cfg.contextWindow ? { contextWindow: cfg.contextWindow } : {}),
  };
}

/** Set in this process (case-insensitive, as Windows env names are) or stored in the CLI's `.env`. */
function envIsSet(env: string): boolean {
  const lower = env.toLowerCase();
  const inProcess = Object.entries(process.env).some(([k, v]) => k.toLowerCase() === lower && !!v?.trim());
  return inProcess || readCliStoredEnvValue(env) !== undefined;
}

/** Set, but not by the CLI: the user's own variable (shell, OS User env). Never written or cleared here. */
function isAmbientOnly(env: string): boolean {
  return readCliStoredEnvValue(env) === undefined && envIsSet(env);
}

/**
 * Validate a new entry against the settings on disk, without the key. Returns the normalized config, or
 * throws the reason. `/provider add` calls it before asking for the key, so a typo costs no key entry.
 */
export function validateNewCustomProvider(input: CustomProviderDraft): CustomProviderConfig {
  const existing = loadUserSettings().customProviders ?? {};
  if (Object.hasOwn(existing, input.name)) {
    throw new Error(`Custom provider '${input.name}' already exists; remove it first (provider remove ${input.name})`);
  }
  if (!/^[a-z]/.test(input.name)) {
    throw new Error(
      `Custom provider name must start with a letter (its key variable is ${deriveApiKeyEnv(input.name)})`,
    );
  }
  // Every variable a stored entry names is taken, valid entry or not: two providers must never share a key.
  const usedEnvs = new Set(
    Object.values(existing).flatMap((e) =>
      typeof (e as { apiKeyEnv?: unknown })?.apiKeyEnv === "string" ? [(e as StoredEntry).apiKeyEnv.toLowerCase()] : [],
    ),
  );
  const apiKeyEnv = deriveApiKeyEnv(input.name);
  // Checked before the generic validation so the refusal names the variable: add would overwrite it
  // (.env, process.env, the OS User env) and remove would delete it.
  const reserved = reservedKeyEnvReason(apiKeyEnv);
  if (reserved) {
    throw new Error(`Cannot add custom provider '${input.name}': its key variable ${apiKeyEnv} is ${reserved}`);
  }
  if (envIsSet(apiKeyEnv)) {
    throw new Error(
      `Cannot add custom provider '${input.name}': ${apiKeyEnv} is already set (your environment or ` +
        "~/.muonroi-cli/.env) and may belong to another tool; pick another name, or unset it first",
    );
  }
  const result = validateCustomProvider(
    input.name,
    storedEntry({
      protocol: input.protocol,
      baseURL: input.baseURL,
      apiKeyEnv,
      models: input.models,
      contextWindow: input.contextWindow,
    }),
    usedEnvs,
  );
  if (typeof result === "string") throw new Error(`Cannot add custom provider '${input.name}': ${result}`);
  if (result.protocol === "anthropic" && !/\/v1\/?$/.test(new URL(result.baseURL).pathname)) {
    // @ai-sdk/anthropic appends only `/messages`; without `/v1` every request 404s.
    throw new Error(
      "Cannot add custom provider: the anthropic protocol baseURL must end with /v1 (e.g. https://host/anthropic/v1)",
    );
  }
  return result;
}

/**
 * Probe an endpoint with a key that is not stored yet: `GET <baseURL>/models`, then one minimal
 * request against the first model. `models: "discover"` needs `/models`; an explicit list tolerates a
 * gateway without it, because the request itself proves the key and the model. Never throws.
 */
export async function probeCustomProvider(
  cfg: CustomProviderConfig,
  apiKey: string,
  opts: ProbeOptions = {},
): Promise<ProbeResult> {
  const keyError = customProviderKeyError(apiKey);
  if (keyError) return { ok: false, reason: keyError };
  redactor.enrollSecret(apiKey);

  const listed = await listModelsWithKey(cfg, apiKey, opts);
  let models: string[];
  if (cfg.models === "discover") {
    if (!listed.ok) return { ok: false, reason: `GET /models failed: ${redactReason(listed.reason)}` };
    models = listed.ids;
  } else {
    models = cfg.models;
  }
  // A discover list may open with a model that cannot chat (an embedding model): try a few ids, but stop
  // at once on 401/403, which no other model will fix.
  const candidates = cfg.models === "discover" ? models.slice(0, MAX_PROBE_MODELS) : models.slice(0, 1);
  if (candidates.length === 0) return { ok: false, reason: "no model to probe" };
  const failures: string[] = [];
  for (const model of candidates) {
    const failure = await requestOnce(cfg, apiKey, model, opts);
    if (!failure) return { ok: true, models };
    failures.push(`request to model '${model}' failed: ${redactReason(failure.reason)}`);
    if (failure.status === 401 || failure.status === 403) break;
  }
  return { ok: false, reason: failures.join("; ") };
}

/** One minimal request; undefined on success, the failure otherwise. Never throws. */
async function requestOnce(
  cfg: CustomProviderConfig,
  apiKey: string,
  model: string,
  opts: ProbeOptions,
): Promise<{ reason: string; status?: number } | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const factory = CustomProviderStrategy.forProbe(cfg, apiKey);
    await generateText({
      model: factory(model),
      prompt: "ping",
      maxOutputTokens: cfg.protocol === "openai-responses" ? RESPONSES_MIN_OUTPUT_TOKENS : 1,
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    return undefined;
  } catch (err) {
    // APICallError carries the HTTP status; its message is often only the body's text.
    const status = (err as { statusCode?: unknown })?.statusCode;
    const message = err instanceof Error ? err.message : String(err);
    if (controller.signal.aborted) return { reason: "request timed out" };
    return typeof status === "number" ? { reason: `HTTP ${status}: ${message}`, status } : { reason: message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Rebuild the catalog (custom rows included) and the provider's factory. The settings change is already
 * on disk when this runs, so a failure here (e.g. the catalog is offline) is reported, not thrown: the
 * add/remove happened and shows up at the next catalog load.
 */
async function refresh(name: string, registerFactory: boolean): Promise<void> {
  if (registerFactory) {
    try {
      createProviderFactory(name as ProviderId, {});
    } catch (err) {
      console.warn(`[custom-providers] could not build the '${name}' factory now: ${redactReason(String(err))}`);
    }
  } else {
    dropProviderFactory(name);
  }
  try {
    const { loadCatalog } = await import("../../models/registry.js");
    await loadCatalog();
  } catch (err) {
    console.warn(
      `[custom-providers] the change to '${name}' is saved, but the model list could not be refreshed now: ${redactReason(
        err instanceof Error ? err.message : String(err),
      )}`,
    );
  }
}

/**
 * Add a custom provider. The key is stored only after the probe passes, and the settings entry is
 * written before anything else may set `defaultModel` to one of its ids (saveUserSettings normalizes
 * `defaultModel` against the providers on disk).
 *
 * @throws Error with the reason (validation or probe); nothing is stored in that case.
 */
export async function addCustomProvider(
  input: NewCustomProvider,
  opts: ProbeOptions = {},
): Promise<CustomProviderConfig> {
  const keyError = customProviderKeyError(input.apiKey);
  if (keyError) throw new Error(`Cannot add custom provider '${input.name}': ${keyError}`);
  const cfg = validateNewCustomProvider(input);

  const probe = await probeCustomProvider(cfg, input.apiKey, opts);
  if (!probe.ok) throw new Error(`Custom provider '${cfg.name}' probe failed: ${probe.reason}`);

  // validateNewCustomProvider refused a variable that was already set, so this call owns it: a failed
  // settings write must not leave an orphan key behind.
  persistEnvVar(cfg.apiKeyEnv, input.apiKey);
  try {
    const current = loadUserSettings().customProviders ?? {};
    saveUserSettings({ customProviders: { ...current, [cfg.name]: storedEntry(cfg) } });
  } catch (err) {
    try {
      clearEnvVar(cfg.apiKeyEnv);
    } catch (cleanupErr) {
      console.error(
        `[custom-providers] could not roll back ${cfg.apiKeyEnv} after a failed settings write: ${redactReason(
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        )}`,
      );
    }
    throw err;
  }
  if (cfg.models === "discover" && probe.models) setDiscoveredModels(cfg.name, probe.models);
  await refresh(cfg.name, true);
  return cfg;
}

/** Replace a configured custom provider's key (picker `K` on a custom chip). Probes before storing. */
export async function setCustomProviderKey(name: string, apiKey: string, opts: ProbeOptions = {}): Promise<void> {
  const cfg = getCustomProviders().find((p) => p.name === name);
  if (!cfg) throw new Error(`No custom provider named '${name}'`);
  if (isAmbientOnly(cfg.apiKeyEnv)) {
    throw new Error(`${cfg.apiKeyEnv} is set outside muonroi-cli (shell or OS environment); change it there`);
  }
  const probe = await probeCustomProvider(cfg, apiKey, opts);
  if (!probe.ok) throw new Error(`Custom provider '${name}' probe failed: ${probe.reason}`);
  persistEnvVar(cfg.apiKeyEnv, apiKey);
  if (cfg.models === "discover" && probe.models) setDiscoveredModels(name, probe.models);
  await refresh(name, true);
}

export interface RemoveResult {
  /** The key variable was CLI-stored and is now cleared from .env, process.env and the OS User env. */
  keyCleared: boolean;
  /** The variable, when it was left alone (reserved, shared, or set outside muonroi-cli). */
  keyKept?: string;
  /** Settings that pinned one of its models and were cleared, e.g. `roleModels.research`. */
  clearedPins: string[];
}

const isRemovedModel =
  (name: string) =>
  (id: unknown): boolean =>
    typeof id === "string" && id.startsWith(`${name}/`);

/**
 * Remove a custom provider: its settings entry, its key variable (only when the CLI stored it), its
 * discovered ids, its rows and its factory. Every user setting (and the cwd project's) that pins one
 * of its models is cleared too: once the entry is gone, `<name>/<model>` is not in the catalog and
 * fails loudly. Pins elsewhere (other projects, resumed sessions) fail the same way.
 */
export async function removeCustomProvider(name: string, cwd: string = process.cwd()): Promise<RemoveResult> {
  const settings = loadUserSettings();
  const current = settings.customProviders ?? {};
  if (!Object.hasOwn(current, name)) throw new Error(`No custom provider named '${name}'`);
  // A custom sub-agent's `model` is required: replacing it would pick a model the user did not choose, and
  // leaving it would fall through to the official model of the same name. Refuse before changing anything.
  const blocking = (settings.subAgents ?? []).filter((a) => a?.model?.startsWith(`${name}/`));
  if (blocking.length > 0) {
    throw new Error(
      `Cannot remove custom provider '${name}': sub-agent(s) ${blocking
        .map((a) => `'${a.name}' (model ${a.model})`)
        .join(", ")} use it. Change their model or delete them first, then remove the provider.`,
    );
  }
  const { [name]: removed, ...rest } = current;
  const env = typeof removed?.apiKeyEnv === "string" ? removed.apiKeyEnv : undefined;
  const sharedWith = Object.values(rest).some((e) => e?.apiKeyEnv?.toLowerCase() === env?.toLowerCase());
  const pinned = isRemovedModel(name);
  const clearedPins: string[] = [];

  const user: Partial<UserSettings> = { customProviders: rest };
  if (pinned(settings.defaultModel)) {
    user.defaultModel = undefined;
    clearedPins.push("defaultModel");
  }
  for (const field of ["roleModels", "modeModels"] as const) {
    const map = (settings[field] ?? {}) as Record<string, string | undefined>;
    const hits = Object.keys(map).filter((k) => pinned(map[k]));
    if (hits.length === 0) continue;
    (user as Record<string, unknown>)[field] = Object.fromEntries(
      Object.entries(map).filter(([k]) => !hits.includes(k)),
    );
    clearedPins.push(...hits.map((k) => `${field}.${k}`));
  }
  if (settings.disabledModels?.some(pinned)) {
    user.disabledModels = settings.disabledModels.filter((m) => !pinned(m));
    clearedPins.push("disabledModels");
  }
  const efforts = settings.reasoningEffortByModel ?? {};
  if (Object.keys(efforts).some(pinned)) {
    user.reasoningEffortByModel = Object.fromEntries(Object.entries(efforts).filter(([k]) => !pinned(k)));
    clearedPins.push("reasoningEffortByModel");
  }
  saveUserSettings(user);

  const project = loadProjectSettings(cwd);
  const projectPatch: Partial<ProjectSettings> = {};
  for (const field of ["model", "subAgentModel"] as const) {
    if (!pinned(project[field])) continue;
    projectPatch[field] = undefined;
    clearedPins.push(`project ${field}`);
  }
  if (Object.keys(projectPatch).length > 0) saveProjectSettings(projectPatch, cwd);

  // Clear only what the CLI stored: never a reserved variable, one shared with another entry, or the
  // user's own variable (an ambient KIMI_API_KEY the entry was hand-pointed at).
  let keyCleared = false;
  let keyKept: string | undefined;
  if (env) {
    if (!reservedKeyEnvReason(env) && !sharedWith && readCliStoredEnvValue(env) !== undefined) {
      clearEnvVar(env);
      keyCleared = true;
    } else {
      keyKept = env;
    }
  }
  clearDiscoveredModels(name);
  await refresh(name, false);
  return { keyCleared, ...(keyKept ? { keyKept } : {}), clearedPins };
}

/** One line for the TUI and CLI after a remove. */
export function describeRemoval(name: string, result: RemoveResult): string {
  const key = result.keyCleared
    ? "its stored key was cleared"
    : result.keyKept
      ? `${result.keyKept} was left untouched (not stored by muonroi-cli, or not its own)`
      : "it had no key variable";
  const pins = result.clearedPins.length > 0 ? `; cleared pins: ${result.clearedPins.join(", ")}` : "";
  return `Removed custom provider '${name}'; ${key}${pins}.`;
}

/** Human-readable list for `/provider list` and `provider list`. Never prints a key, only whether it is set. */
export function describeCustomProviders(): string {
  const providers = getCustomProviders();
  if (providers.length === 0) {
    return "No custom providers. Add one with /provider add <name> <protocol> <baseURL> [--models a,b|discover].";
  }
  const discovered = getDiscoveredModels();
  const lines = [`Custom providers: ${providers.map((p) => p.name).join(", ")}`];
  for (const p of providers) {
    const keyState = process.env[p.apiKeyEnv]?.trim() ? "set" : "missing";
    const models =
      p.models === "discover"
        ? `discover (${discovered.get(p.name)?.join(", ") || "none found yet"})`
        : p.models.join(", ");
    lines.push(`  ${p.name}  ${p.protocol}  ${p.baseURL}`);
    lines.push(`    key: ${p.apiKeyEnv} (${keyState})  models: ${models}`);
  }
  return lines.join("\n");
}
