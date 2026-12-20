/**
 * Which model and endpoint a call uses: the catalog default (skipping disabled models), the
 * env > project > mode > user model preference, the API key and base URL, the per-model reasoning
 * effort, and the per-role models.
 */
import {
  getEffectiveReasoningEffort,
  getFirstCatalogModel,
  getFirstCatalogProvider,
  getModelByTier,
  getModelInfo,
  MODELS,
  normalizeModelId,
} from "../models/registry.js";
import { PROVIDER_ENDPOINTS } from "../providers/endpoints.js";
import type { ProviderId } from "../providers/types.js";
import type { AgentMode, ReasoningEffort } from "../types/index";
import { logger } from "./logger.js";
import { getDefaultProvider, isModelDisabled, isProviderDisabled } from "./settings-provider-toggles.js";
import { loadProjectSettings, loadUserSettings } from "./settings-store.js";
import type { ModelRole } from "./settings-types.js";

export function getCatalogDefaultModel(): string {
  // Every step skips models the user disabled (model-level or whole provider):
  // a default that lands on a disabled provider makes selectOrchestratorModel
  // throw at Agent construction.
  const enabled = (m: { id: string }): boolean => !isModelDisabled(m.id);
  const provider = getDefaultProvider();
  if (provider && !isProviderDisabled(provider)) {
    // Stay on the user's default provider while it has any enabled row: disabling its fast model must
    // not move the session to another provider (and another subscription).
    for (const tier of ["fast", "balanced", "premium"] as const) {
      const m = getModelByTier(tier, provider, enabled);
      if (m) return m.id;
    }
  }
  const m = getModelByTier("fast", undefined, enabled);
  if (m) return m.id;
  // An empty catalog fails here with the registry's own error; past it, a miss means the user disabled every row.
  const first = getFirstCatalogModel();
  if (enabled(first)) return first.id;
  try {
    return getFirstCatalogModel(enabled).id;
  } catch (err) {
    logger.file("warn", "cli", `[settings-model] no enabled catalog model: ${(err as Error).message}`);
    throw new Error(
      "Every catalog model is disabled. Re-enable a provider in /providers or edit disabledProviders in user-settings.json.",
    );
  }
}

export function getApiKey(): string | undefined {
  // Test escape hatch (api-key harness spec): suppress all key sources so the
  // boot flow reaches the provider picker. See src/index.ts resolveKeyForModel.
  if (process.env.MUONROI_TEST_NO_KEYCHAIN === "1") return undefined;
  // Env-only: the legacy plaintext `settings.apiKey` is migrated to the
  // env-store on first run (migrateLegacyKeysToEnv) and no longer read here.
  return process.env.MUONROI_API_KEY || undefined;
}

export function getBaseURL(provider?: string): string {
  if (process.env.MUONROI_BASE_URL) return process.env.MUONROI_BASE_URL;
  const id = (provider ?? getDefaultProvider() ?? detectProviderFromCatalog()) as ProviderId;
  const endpoint = PROVIDER_ENDPOINTS[id]?.apiBase;
  if (!endpoint)
    throw new Error(`No API base URL for provider "${id}". Configure a provider in settings or the model catalog API.`);
  return endpoint;
}

function detectProviderFromCatalog(): string {
  return getFirstCatalogProvider();
}

export type ModelPinSource = "env" | "project" | "mode" | "user";
/** A configured (ambient) model pin the resolver skipped because the user disabled it or its provider. */
export interface SkippedModelPin {
  modelId: string;
  source: ModelPinSource;
  reason: "provider-disabled" | "model-disabled";
}

/** The ambient pins in precedence order: MUONROI_MODEL > project `model` > `modeModels[mode]` > `defaultModel`. */
function* ambientModelPins(mode?: AgentMode): Generator<{ modelId: string; source: ModelPinSource }> {
  const pick = (id: string | undefined, source: ModelPinSource) =>
    id?.trim() ? { modelId: normalizeModelId(id.trim()), source } : undefined;
  const env = pick(process.env.MUONROI_MODEL, "env");
  if (env) yield env;
  const project = pick(loadProjectSettings().model, "project");
  if (project) yield project;
  const user = loadUserSettings();
  const modeModel = mode ? pick(user.modeModels?.[mode], "mode") : undefined;
  if (modeModel) yield modeModel;
  const defaultModel = pick(user.defaultModel, "user");
  if (defaultModel) yield defaultModel;
}

function disabledReason(modelId: string): SkippedModelPin["reason"] | undefined {
  const provider = getModelInfo(modelId)?.provider;
  if (provider && isProviderDisabled(provider)) return "provider-disabled";
  return isModelDisabled(modelId) ? "model-disabled" : undefined;
}

let skippedModelPin: SkippedModelPin | undefined;
const loggedSkippedPins = new Set<string>();

function skipDisabledPin(pin: { modelId: string; source: ModelPinSource }, record: boolean): boolean {
  const reason = disabledReason(pin.modelId);
  if (!reason) return false;
  const skipped = { ...pin, reason };
  if (record) skippedModelPin ??= skipped;
  const key = `${pin.source}:${pin.modelId}:${reason}`;
  if (!loggedSkippedPins.has(key)) {
    loggedSkippedPins.add(key);
    // File only: the boundary that owns the terminal (headless stderr, TUI toast) shows it once.
    logger.file("warn", "cli", formatSkippedModelPinNotice(skipped));
  }
  return true;
}

/**
 * The ambient pin the orchestrator's model resolution last skipped as disabled, cleared on read so the
 * notice is shown once. Set by {@link getExplicitModelPreference} only: an explicit `-m`/constructor model
 * never consults the ambient pins, so it never produces a notice.
 */
export function takeSkippedModelPin(): SkippedModelPin | undefined {
  const pin = skippedModelPin;
  skippedModelPin = undefined;
  return pin;
}

const PIN_SOURCE_LABEL: Record<ModelPinSource, string> = {
  env: "MUONROI_MODEL",
  project: "project .muonroi-cli/settings.json model",
  mode: "modeModels in user-settings.json",
  user: "defaultModel in user-settings.json",
};

/** One-line notice for a skipped pin: the model, where it was set, why it was skipped, and the fix. */
export function formatSkippedModelPinNotice(pin: SkippedModelPin, usingModel?: string): string {
  const provider = getModelInfo(pin.modelId)?.provider;
  const why = pin.reason === "provider-disabled" ? `its provider "${provider}" is disabled` : "the model is disabled";
  const using = usingModel ? `using "${usingModel}" instead` : "falling back to an enabled model";
  return (
    `Configured model "${pin.modelId}" (${PIN_SOURCE_LABEL[pin.source]}) is skipped: ${why}; ${using}. ` +
    "Re-enable it in /providers or edit disabledProviders/disabledModels in user-settings.json; " +
    "change the default with /model."
  );
}

/**
 * The first ambient pin that is not disabled, with its provenance. A disabled pin is stale config, not an
 * instruction: it is skipped (and recorded for {@link takeSkippedModelPin}) and the next source is tried.
 * Unknown ids are NOT skipped here: orchestrator validation rejects them with a catalog hint.
 */
export function getExplicitModelPreference(mode?: AgentMode): { modelId: string; source: ModelPinSource } | undefined {
  for (const pin of ambientModelPins(mode)) {
    if (MODELS.length > 0 && skipDisabledPin(pin, true)) continue;
    return pin;
  }
  return undefined;
}

export function getCurrentModel(mode?: AgentMode): string {
  // Same pins and precedence as getExplicitModelPreference, plus: only honor a pin that resolves to a
  // known catalog entry. Stale configs (e.g. retired ids like "deepseek-chat") otherwise break boot.
  // If the catalog hasn't loaded yet, skip validation and return the raw normalized id.
  const catalogReady = MODELS.length > 0;
  for (const pin of ambientModelPins(mode)) {
    if (!catalogReady) return pin.modelId;
    if (!getModelInfo(pin.modelId)) continue;
    if (skipDisabledPin(pin, false)) continue;
    return pin.modelId;
  }
  return getCatalogDefaultModel();
}

/**
 * Returns the explicitly configured model for a mode, or undefined if none is set.
 * Only MUONROI_MODEL env var suppresses this (absolute override). Project-level model
 * does NOT suppress — modeModels is an explicit per-mode config that applies on mode switch.
 */
export function getModeSpecificModel(mode: AgentMode): string | undefined {
  if (process.env.MUONROI_MODEL) return undefined;

  const user = loadUserSettings();
  const modeModel = user.modeModels?.[mode];
  return modeModel ? normalizeModelId(modeModel) : undefined;
}

export function getReasoningEffortForModel(modelId: string): ReasoningEffort | undefined {
  const normalizedModelId = normalizeModelId(modelId);
  const savedEfforts = loadUserSettings().reasoningEffortByModel ?? {};
  const effort =
    savedEfforts[normalizedModelId] ??
    Object.entries(savedEfforts).find(([savedModelId]) => normalizeModelId(savedModelId) === normalizedModelId)?.[1];
  return getEffectiveReasoningEffort(normalizedModelId, effort);
}

export function getRoleModel(role: ModelRole): string | undefined {
  const configured = loadUserSettings().roleModels?.[role];
  if (!configured) return undefined;
  // Graceful staleness guard (mirrors getCurrentModel's pickValid): a role model
  // persisted before a catalog rename/drop (e.g. "grok-build-0.1" after it was
  // dropped in favor of grok-composer-2.5-fast) must NOT leak a dead id to the
  // runtime, where resolveModelRuntime throws "not found in catalog — cannot
  // determine provider" and takes down the whole council speaker (observed:
  // Experience Auditor on the research role). If the catalog hasn't loaded yet,
  // trust the normalized id; otherwise drop unresolved ids so the caller falls
  // back to its own default instead of crashing.
  const normalized = normalizeModelId(configured);
  if (MODELS.length === 0) return normalized;
  if (getModelInfo(normalized)) {
    // A disabled role model is stale config like a disabled default pin: the caller falls back.
    const reason = disabledReason(normalized);
    if (!reason) return normalized;
    logger.file("warn", "cli", `roleModels.${role} = "${normalized}" is skipped (${reason}); the caller falls back.`);
    return undefined;
  }
  logger.warn(
    "cli",
    `roleModels.${role} = "${configured}" is not in the catalog (renamed or removed); ignoring so the caller falls back to its default. Update it via /config.`,
  );
  return undefined;
}

export function getRoleModels(): Partial<Record<ModelRole, string>> {
  return loadUserSettings().roleModels ?? {};
}
