/**
 * The public settings surface: re-exports the per-responsibility settings-* modules, so every
 * caller keeps importing from "utils/settings.js" (and tests keep mocking / spying this module).
 * Submodules import each other directly, never this barrel.
 *
 * The five functions defined below have no production caller, only tests (see
 * docs/superpowers/plans/2026-12-20-settings-split.md). They stay here, unmoved, rather than
 * being hidden in a new module: lint:reachability cannot flag them because orchestrator.ts
 * dynamically imports this whole module.
 */
import type { SandboxMode } from "./settings-sandbox.js";
import { loadUserSettings } from "./settings-store.js";
import type { TelegramSettings, TelegramStreamingMode } from "./settings-types.js";

export * from "./settings-compaction.js";
export * from "./settings-council.js";
export * from "./settings-integrations.js";
export * from "./settings-lsp.js";
export * from "./settings-model.js";
export * from "./settings-provider-toggles.js";
export * from "./settings-routing.js";
export * from "./settings-sandbox.js";
export * from "./settings-store.js";
export * from "./settings-subagents.js";
export * from "./settings-turn-runtime.js";
export * from "./settings-types.js";
export * from "./settings-workspace.js";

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

export function normalizeSandboxMode(value: unknown): SandboxMode {
  return value === "shuru" ? "shuru" : "off";
}
