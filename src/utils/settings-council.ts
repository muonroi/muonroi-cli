/**
 * Council knobs: debate rounds, model-owned auto-council (enabled, legacy confidence, minimum
 * roles), multi-provider preference, Experience Engine involvement, cost-aware sub-task routing,
 * and the debate language.
 */
import { getCatalogCouncilRouting } from "../models/registry.js";
import { loadUserSettings } from "./settings-store.js";
import type { CouncilExperienceMode } from "./settings-types.js";

export function getCouncilRounds(): number {
  const r = loadUserSettings().councilRounds;
  return typeof r === "number" && r >= 1 ? Math.min(r, 5) : 3;
}

export function isAutoCouncilEnabled(): boolean {
  return loadUserSettings().autoCouncil ?? true;
}

/** Pure validator extracted for testability; clamps user input to a sane range. */
export function normalizeAutoCouncilConfidence(val: unknown): number {
  if (typeof val === "number" && val >= 0.5 && val <= 1.0) return val;
  return 0.85; // default — only trigger on clearly-architectural prompts
}

/** Pure validator extracted for testability; clamps user input to a sane range. */
export function normalizeAutoCouncilMinRoles(val: unknown): number {
  if (typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= 4) return val;
  return 2; // default — a "debate" needs at least two participants
}

export function getAutoCouncilConfidence(): number {
  return normalizeAutoCouncilConfidence(loadUserSettings().autoCouncilConfidence);
}

export function getAutoCouncilMinRoles(): number {
  return normalizeAutoCouncilMinRoles(loadUserSettings().autoCouncilMinRoles);
}

export function isCouncilMultiProviderPreferred(): boolean {
  const user = loadUserSettings().councilPreferMultiProvider;
  if (user !== undefined) return user;
  return getCatalogCouncilRouting()?.prefer_multi_provider ?? true;
}

export function getCouncilExperienceMode(): CouncilExperienceMode {
  return loadUserSettings().councilExperienceMode ?? "advisory";
}

export function isCouncilCostAware(): boolean {
  return loadUserSettings().councilCostAware ?? true;
}

/**
 * Normalize a raw councilLanguage value (Feature B). Trims + lowercases the two
 * reserved modes ("auto", "english"); any other non-empty string is preserved
 * as-is (trimmed) so locale labels keep the user's exact casing (e.g. "日本語").
 * Empty / non-string → "auto".
 */
export function normalizeCouncilLanguage(raw: unknown): string {
  if (typeof raw !== "string") return "auto";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "auto";
  const lower = trimmed.toLowerCase();
  if (lower === "auto" || lower === "english") return lower;
  return trimmed;
}

export function getCouncilLanguage(): string {
  return normalizeCouncilLanguage(loadUserSettings().councilLanguage);
}
