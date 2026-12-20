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
    const m = getModelByTier("fast", provider, enabled);
    if (m) return m.id;
  }
  const m = getModelByTier("fast", undefined, enabled);
  if (m) return m.id;
  return getFirstCatalogModel(enabled).id;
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

const warnedDisabledConfiguredModels = new Set<string>();

/** Explicit preference only: retain provenance and let orchestrator validation reject stale pins. */
export function getExplicitModelPreference(
  mode?: AgentMode,
): { modelId: string; source: "env" | "project" | "mode" | "user" } | undefined {
  const pick = (id: string | undefined, source: "env" | "project" | "mode" | "user") =>
    id?.trim() ? { modelId: normalizeModelId(id.trim()), source } : undefined;
  const env = pick(process.env.MUONROI_MODEL, "env");
  if (env) return env;
  const project = pick(loadProjectSettings().model, "project");
  if (project) return project;
  const user = loadUserSettings();
  return (mode ? pick(user.modeModels?.[mode], "mode") : undefined) ?? pick(user.defaultModel, "user");
}

export function getCurrentModel(mode?: AgentMode): string {
  // Only honor a configured model if it resolves to a known catalog entry.
  // Stale configs (e.g. retired ids like "deepseek-chat") otherwise break boot.
  // If the catalog hasn't loaded yet, skip validation and return the raw normalized id.
  const catalogReady = MODELS.length > 0;
  const pickValid = (id: string | undefined): string | undefined => {
    if (!id) return undefined;
    const normalized = normalizeModelId(id);
    if (!catalogReady) return normalized;
    if (!getModelInfo(normalized)) return undefined;
    // A configured model whose provider/model the user disabled is stale
    // config, not an instruction: honouring it crashes boot in
    // selectOrchestratorModel. Fall through to the next source instead.
    if (isModelDisabled(normalized)) {
      if (!warnedDisabledConfiguredModels.has(normalized)) {
        warnedDisabledConfiguredModels.add(normalized);
        logger.warn("cli", "Ignoring configured model: it or its provider is disabled", { model: normalized });
      }
      return undefined;
    }
    return normalized;
  };

  const envModel = pickValid(process.env.MUONROI_MODEL);
  if (envModel) return envModel;

  const project = loadProjectSettings();
  const projectModel = pickValid(project.model);
  if (projectModel) return projectModel;

  if (mode) {
    const user = loadUserSettings();
    const modeModel = pickValid(user.modeModels?.[mode]);
    if (modeModel) return modeModel;
  }

  const user = loadUserSettings();
  return pickValid(user.defaultModel) ?? getCatalogDefaultModel();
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
  if (getModelInfo(normalized)) return normalized;
  logger.warn(
    "cli",
    `roleModels.${role} = "${configured}" is not in the catalog (renamed or removed); ignoring so the caller falls back to its default. Update it via /config.`,
  );
  return undefined;
}

export function getRoleModels(): Partial<Record<ModelRole, string>> {
  return loadUserSettings().roleModels ?? {};
}
