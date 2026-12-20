import { getCatalogCouncilRouting, getModelIds, normalizeModelId } from "../models/registry.js";
import type { SandboxMode } from "./settings-sandbox.js";
import { loadUserSettings, saveUserSettings } from "./settings-store.js";
import type {
  CouncilExperienceMode,
  CustomSubagentConfig,
  McpServerConfig,
  PeakHourPolicy,
  TelegramSettings,
  TelegramStreamingMode,
} from "./settings-types.js";

export * from "./settings-compaction.js";
export * from "./settings-lsp.js";
export * from "./settings-model.js";
export * from "./settings-provider-toggles.js";
export * from "./settings-sandbox.js";
export * from "./settings-store.js";
export * from "./settings-turn-runtime.js";
export * from "./settings-types.js";
export * from "./settings-workspace.js";

const RESERVED_SUBAGENT_NAMES = new Set([
  "general",
  "explore",
  "vision",
  "verify",
  "verify-detect",
  "verify-manifest",
  "computer",
]);

export function isReservedSubagentName(name: string): boolean {
  return RESERVED_SUBAGENT_NAMES.has(name.trim().toLowerCase());
}

export function parseSubAgentsRawList(raw: unknown): CustomSubagentConfig[] {
  if (!Array.isArray(raw)) return [];

  const validModels = new Set(getModelIds());
  const seen = new Set<string>();
  const agents: CustomSubagentConfig[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;

    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const model = typeof entry.model === "string" ? normalizeModelId(entry.model) : "";
    const instruction = typeof entry.instruction === "string" ? entry.instruction : "";

    if (!name || isReservedSubagentName(name) || !validModels.has(model)) {
      continue;
    }

    const dedupeKey = name.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    agents.push({ name, model, instruction });
  }

  return agents;
}

export function loadValidSubAgents(): CustomSubagentConfig[] {
  return parseSubAgentsRawList(loadUserSettings().subAgents);
}

export function getTelegramBotToken(): string | undefined {
  const env = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (env) return env;
  return loadUserSettings().telegram?.botToken?.trim();
}

export function saveApprovedTelegramUserId(userId: number): void {
  const settings = loadUserSettings();
  const approvedUserIds = new Set(settings.telegram?.approvedUserIds ?? []);
  approvedUserIds.add(userId);
  saveUserSettings({
    telegram: {
      ...settings.telegram,
      approvedUserIds: [...approvedUserIds],
    },
  });
}

export function resolveTelegramStreamSettings(t: TelegramSettings | undefined): {
  streaming: TelegramStreamingMode;
  typingIndicator: boolean;
  nativeDrafts: boolean;
} {
  return {
    streaming: t?.streaming === "off" ? "off" : "partial",
    typingIndicator: t?.typingIndicator !== false,
    nativeDrafts: t?.nativeDrafts === true,
  };
}

export function resolveTelegramAudioInputSettings(t: TelegramSettings | undefined): {
  enabled: boolean;
  language: string;
} {
  return {
    enabled: t?.audioInput?.enabled !== false,
    language: t?.audioInput?.language?.trim() || "en",
  };
}

export function loadMcpServers(): McpServerConfig[] {
  return loadUserSettings().mcp?.servers ?? [];
}

export function saveMcpServers(servers: McpServerConfig[]): void {
  saveUserSettings({ mcp: { servers } });
}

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

/**
 * Whether the auto-council path runs the pre-debate clarification interview
 * (model-designed askcards) before debating. Default true so a broadly-scoped
 * "debate mode" request is clarified first. Env override wins over the user
 * setting for quick dev toggling; env "0"/"false" disables, "1"/"true" enables.
 */
export function isAutoCouncilClarifyEnabled(): boolean {
  const env = process.env.MUONROI_AUTOCOUNCIL_CLARIFY?.trim().toLowerCase();
  if (env === "0" || env === "false") return false;
  if (env === "1" || env === "true") return true;
  return loadUserSettings().autoCouncilClarify ?? true;
}

/**
 * Whether auto-council should be skipped when the session model is a reasoning
 * model. Default true. Env override wins over the user setting for quick dev
 * toggling; env "0"/"false" disables the skip (forces council), "1"/"true"
 * enables the skip.
 */
export function isAutoCouncilSkipReasoning(): boolean {
  const env = process.env.MUONROI_AUTOCOUNCIL_SKIP_REASONING?.trim().toLowerCase();
  if (env === "0" || env === "false") return false;
  if (env === "1" || env === "true") return true;
  return loadUserSettings().autoCouncilSkipReasoning ?? true;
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

export function normalizeSandboxMode(value: unknown): SandboxMode {
  return value === "shuru" ? "shuru" : "off";
}
