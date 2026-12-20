/**
 * Project-scoped settings for the current working directory: the `.muonroi-cli/settings.json`
 * pins (model, sub-agent model, router sub-sessions, first-turn tools) and the user+project merge
 * for shell and LSP (project keys win).
 */
import type { NormalizedLspSettings } from "../lsp/types";
import { normalizeModelId } from "../models/registry.js";
import { logger } from "./logger.js";
import { mergeLspSettings } from "./settings-lsp.js";
import { isModelDisabled } from "./settings-provider-toggles.js";
import { loadProjectSettings, loadUserSettings } from "./settings-store.js";
import type { ShellSettings } from "./shell";

/**
 * True when the ACTIVE project (`.muonroi-cli/settings.json` at process.cwd())
 * pins `model` explicitly. Gap (d): the per-turn router (`router/decide.ts`,
 * called every turn from `orchestrator/message-processor.ts` for the MAIN
 * conversation turn) is allowed to downgrade the session's default model to a
 * cheaper tier for turns that look trivial (PIL-classified) — by design, see
 * `applyPromotionCap`'s doc comment: "the router may downgrade per turn but
 * may not silently promote". That is the right default for a user's own loose
 * `defaultModel` pick, but a repo that ships its own `.muonroi-cli/settings.json`
 * pin (e.g. so every agent — Claude Code, muonroi-cli, … — runs the same
 * orchestrator model under a shared framework) means the pin IS the
 * instruction, not a mere suggestion the router may second-guess. Callers use
 * this to skip per-turn downgrade routing for the main turn only; cheap
 * sub-tasks (tool-loop rounds, council sub-tasks) route independently and are
 * unaffected.
 */
export function isModelPinnedByProject(): boolean {
  return typeof loadProjectSettings().model === "string" && loadProjectSettings().model!.trim().length > 0;
}

/**
 * Round 9 (HR8): the project's explicit sub-agent/sub-session model override
 * (`ProjectSettings.subAgentModel`), trimmed, or `undefined` when unset or
 * blank. Callers that resolve a model for a `SPAWN_SUB_SESSION` child or a
 * delegated sub-agent task check this FIRST — when present, it wins over the
 * main-session `model` pin for that call; when absent, behaviour is
 * unchanged from before this setting existed.
 */
export function getProjectSubAgentModel(): string | undefined {
  const raw = loadProjectSettings().subAgentModel;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // A disabled sub-agent pin is skipped (the fork keeps the session's model) instead of forking a child
  // onto a model the user switched off.
  if (isModelDisabled(normalizeModelId(trimmed))) {
    logger.file("warn", "cli", `subAgentModel "${trimmed}" is disabled; sub-agents keep the session model.`);
    return undefined;
  }
  return trimmed;
}

/**
 * Round 12 (G15): whether a router `SPAWN_SUB_SESSION` decision (or reactive
 * escalation) may fork/resume a child sub-session for this project. See
 * `ProjectSettings.routerSubSessions`'s doc comment. Default `true`
 * (today's behaviour) — only an explicit `false` disables it; any other
 * value (missing key, non-boolean) falls back to `true` rather than
 * silently changing behaviour on a typo.
 */
export function isRouterSubSessionsEnabled(): boolean {
  const raw = loadProjectSettings().routerSubSessions;
  return raw === false ? false : true;
}

/**
 * Whether this project explicitly opted into giving the FIRST turn of a
 * session the full tool set (see `ProjectSettings.firstTurnTools`'s doc
 * comment). Default `false` — every project that has not set this in
 * `.muonroi-cli/settings.json` keeps today's behaviour unchanged.
 */
export function isFirstTurnToolsEnabledByProject(): boolean {
  return loadProjectSettings().firstTurnTools === true;
}

export function getCurrentShellSettings(): ShellSettings {
  const user = loadUserSettings();
  const project = loadProjectSettings();
  return { ...(user.shell ?? {}), ...(project.shell ?? {}) };
}

export function getCurrentLspSettings(): NormalizedLspSettings {
  const user = loadUserSettings();
  const project = loadProjectSettings();
  return mergeLspSettings(user.lsp, project.lsp);
}
