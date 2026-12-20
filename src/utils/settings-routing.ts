/**
 * Per-turn router policy: the peak-hour policy, the tier promotion ceiling and the tier demotion
 * floor relative to the session model.
 */
import { loadUserSettings } from "./settings-store.js";
import type { PeakHourPolicy } from "./settings-types.js";

export function normalizePeakHourPolicy(raw: unknown): PeakHourPolicy {
  if (!raw || typeof raw !== "object") {
    return { enabled: true, mode: "switch" };
  }
  const p = raw as PeakHourPolicy;
  return {
    enabled: p.enabled !== false,
    mode: p.mode === "downgrade" ? "downgrade" : "switch",
  };
}

export function getPeakHourPolicy(): PeakHourPolicy {
  return normalizePeakHourPolicy(loadUserSettings().peakHourPolicy);
}

/**
 * Router tier-promotion ceiling. See UserSettings.routingPromoteMax.
 * Default "balanced" — router may promote up to balanced but never silently
 * to premium. Validated to the three allowed values; any unknown value
 * falls back to the default.
 */
export function getRoutingPromoteMax(): "off" | "balanced" | "any" {
  const raw = loadUserSettings().routingPromoteMax;
  return raw === "off" || raw === "balanced" || raw === "any" ? raw : "balanced";
}

/**
 * Router tier-demotion floor. See UserSettings.routingDemoteMin. Default "fast";
 * any unknown value falls back to it.
 */
export function getRoutingDemoteMin(): "off" | "fast" | "balanced" {
  const raw = loadUserSettings().routingDemoteMin;
  return raw === "off" || raw === "fast" || raw === "balanced" ? raw : "fast";
}
