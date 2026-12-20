/**
 * Which providers and models the user switched off in the picker, and the preferred (default)
 * provider. Reads and persists `disabledProviders`, `disabledModels`, `defaultProvider`.
 */
import { getModelInfo } from "../models/registry.js";
import { getCustomProviders } from "../providers/custom/config.js";
import type { ProviderId } from "../providers/types.js";
import { ALL_PROVIDER_IDS } from "../providers/types.js";
import { loadUserSettings, saveUserSettings } from "./settings-store.js";

export function getDisabledProviders(): ProviderId[] {
  const raw = loadUserSettings().disabledProviders;
  if (!Array.isArray(raw)) return [];
  const custom = new Set(getCustomProviders().map((c) => c.name));
  return raw.filter(
    (p): p is ProviderId =>
      typeof p === "string" && ((ALL_PROVIDER_IDS as readonly string[]).includes(p) || custom.has(p)),
  );
}

export function isProviderDisabled(provider: ProviderId | (string & {})): boolean {
  return getDisabledProviders().includes(provider as ProviderId);
}

export function setProviderDisabled(provider: ProviderId, disabled: boolean): ProviderId[] {
  const current = new Set(getDisabledProviders());
  if (disabled) current.add(provider);
  else current.delete(provider);
  const next = [...current];
  saveUserSettings({ disabledProviders: next });
  return next;
}

export function getDisabledModels(): string[] {
  const raw = loadUserSettings().disabledModels;
  if (!Array.isArray(raw)) return [];
  return raw.filter((m): m is string => typeof m === "string");
}

export function isModelDisabled(modelId: string): boolean {
  const info = getModelInfo(modelId);
  if (info?.provider && isProviderDisabled(info.provider as ProviderId)) return true;
  return getDisabledModels().includes(modelId);
}

export function setModelDisabled(modelId: string, disabled: boolean): string[] {
  const current = new Set(getDisabledModels());
  if (disabled) current.add(modelId);
  else current.delete(modelId);
  const next = [...current];
  saveUserSettings({ disabledModels: next });
  return next;
}

/**
 * Preferred provider. The splash UI persists this when the user picks a
 * provider as default; the router then auto-selects a model from this
 * provider's catalog. Returns null when nothing is pinned.
 */
export function getDefaultProvider(): ProviderId | null {
  const raw = loadUserSettings().defaultProvider;
  if (typeof raw !== "string") return null;
  if (!(ALL_PROVIDER_IDS as readonly string[]).includes(raw)) return null;
  return raw as ProviderId;
}

export function setDefaultProvider(provider: ProviderId): void {
  saveUserSettings({ defaultProvider: provider });
}
