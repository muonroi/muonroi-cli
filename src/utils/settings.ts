import type { NormalizedLspSettings } from "../lsp/types";
import {
  getCatalogCouncilRouting,
  getEffectiveReasoningEffort,
  getFirstCatalogModel,
  getFirstCatalogProvider,
  getModelByTier,
  getModelIds,
  getModelInfo,
  MODELS,
  normalizeModelId,
} from "../models/registry.js";
import { getCustomProviders } from "../providers/custom/config.js";
import { apiBaseFor, PROVIDER_ENDPOINTS } from "../providers/endpoints.js";
import type { ProviderId } from "../providers/types.js";
import { ALL_PROVIDER_IDS } from "../providers/types.js";
import type { AgentMode, ReasoningEffort } from "../types/index";
import { isIdealRunUnlimited } from "./ideal-run-scope.js";
import { logger } from "./logger.js";
import { mergeLspSettings } from "./settings-lsp.js";
import { loadProjectSettings, loadUserSettings, saveUserSettings } from "./settings-store.js";
import type {
  CouncilExperienceMode,
  CustomSubagentConfig,
  McpServerConfig,
  ModelRole,
  PeakHourPolicy,
  TelegramSettings,
  TelegramStreamingMode,
  UserSettings,
} from "./settings-types.js";
import type { ShellSettings } from "./shell";

export * from "./settings-lsp.js";
export * from "./settings-store.js";
export * from "./settings-types.js";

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
  return trimmed.length > 0 ? trimmed : undefined;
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

function isNonNullObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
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

export function getReasoningEffortForModel(modelId: string): ReasoningEffort | undefined {
  const normalizedModelId = normalizeModelId(modelId);
  const savedEfforts = loadUserSettings().reasoningEffortByModel ?? {};
  const effort =
    savedEfforts[normalizedModelId] ??
    Object.entries(savedEfforts).find(([savedModelId]) => normalizeModelId(savedModelId) === normalizedModelId)?.[1];
  return getEffectiveReasoningEffort(normalizedModelId, effort);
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

export function isAutoCompactAfterTurnEnabled(): boolean {
  return loadUserSettings().autoCompactAfterTurn ?? true;
}

export function getAutoCompactThresholdPct(): number {
  const val = loadUserSettings().autoCompactThresholdPct;
  if (typeof val === "number" && val >= 0.05 && val <= 0.5) return val;
  return 0.4; // default 40% — Reduced from 25% after session bf58d0f46b51 analysis: 13 compacts in 43min generated 1.3M uncached tokens. Higher threshold = fewer compacts = less compaction overhead. For DeepSeek 128K context: fires at 51K instead of 32K.
}

export function getAutoCompactMinNewTokens(): number {
  const val = loadUserSettings().autoCompactMinNewTokens;
  if (typeof val === "number" && val >= 0 && val <= 200_000) return val;
  return 20_000; // Observed thrash: re-compact after ~14K new tokens (session ff932f8568e8).
}

/**
 * Absolute-token floor for the post-turn auto-compaction trigger, applied as a
 * cap ON TOP of the window-relative threshold: the effective trigger is
 * `min(window × thresholdPct, absoluteFloor)`.
 *
 * Why: the window-relative floor (40% of contextWindow) scales with the model's
 * window. On a large-window model — DeepSeek 256K → 102K, or a 1M model → 400K —
 * a session can accumulate 60–100K+ of DISTINCT, uncached tool-result history
 * that re-bills FRESH on every call and never trips compaction, because it stays
 * under 40% of the huge window (measured: session 47b3a8a546ca carried ~57K of
 * tool-result history for 15 turns at 8% cache on a 256K model, 0 compactions).
 * An explicit absolute bound can limit this cost. Large models default to
 * their window-relative threshold. Preserve the historical bound for small
 * and unknown windows. MUONROI_AUTO_COMPACT_ABS_FLOOR=0 disables the bound.
 */
export function getAutoCompactAbsoluteFloorTokens(contextWindowTokens = 0): number {
  // `/ideal` has no limits (user decision). This floor is an absolute token count
  // chosen for cost ("bounds windows > 200K"), not a property of the model's
  // window, so it is off inside an `/ideal` run. The window-relative trigger
  // (contextWindow × thresholdPct, orchestrator.ts) still applies there.
  if (isIdealRunUnlimited()) return 0;
  const envRaw = process.env.MUONROI_AUTO_COMPACT_ABS_FLOOR;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    // 0 explicitly disables the cap; otherwise clamp to a sane band.
    if (Number.isFinite(n) && n === 0) return 0;
    if (Number.isFinite(n) && n >= 2_000 && n <= 1_000_000) return Math.floor(n);
  }
  const val = loadUserSettings().autoCompactAbsoluteFloorTokens;
  if (typeof val === "number" && val === 0) return 0;
  if (typeof val === "number" && val >= 2_000 && val <= 1_000_000) return Math.floor(val);
  // Large-window sessions default to the relative threshold. An explicitly
  // configured absolute bound still applies when a user prefers shorter history.
  return contextWindowTokens > 200_000 ? 0 : 80_000;
}

/**
 * Per-invocation cap on cumulative tool-output chars inside a `task`
 * sub-agent. See orchestrator/sub-agent-cap.ts for the tiered compression
 * schedule. Env override: MUONROI_SUB_AGENT_BUDGET_CHARS.
 */
/** Codex `project_doc_max_bytes` default (32 KiB). */
export const DEFAULT_PROJECT_DOC_MAX_BYTES = 32 * 1024;

/** See `UserSettings.projectDocMaxBytes`. Invalid values fall back to the default. */
export function getProjectDocMaxBytes(): number {
  const val = loadUserSettings().projectDocMaxBytes;
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.floor(val);
  return DEFAULT_PROJECT_DOC_MAX_BYTES;
}

/** See `UserSettings.projectDocFallbackFilenames`. Raw list; the loader validates each entry. */
export function getProjectDocFallbackFilenames(): string[] {
  const val = loadUserSettings().projectDocFallbackFilenames;
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string");
}

export function getSubAgentBudgetChars(): number {
  // Workers trim against the visible result history and stop at twice this
  // amount of total served output. /ideal disables both limits.
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  const envRaw = process.env.MUONROI_SUB_AGENT_BUDGET_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 20_000 && n <= 5_000_000) return Math.floor(n);
  }
  const val = loadUserSettings().subAgentBudgetChars;
  if (typeof val === "number" && val >= 20_000 && val <= 5_000_000) return Math.floor(val);
  return 240_000;
}

/**
 * Stall watchdog timeout (ms) for streaming model calls: if the provider sends
 * no stream chunk for this long, the stream is aborted and the error is
 * surfaced as a toast instead of leaving the agent silently frozen. Re-armed on
 * every chunk, so it only fires on genuine stalls (first-chunk or mid-stream),
 * never on an actively-producing stream. Range 10_000–600_000; 0 disables.
 * Default 120_000 (2 min). Env override: MUONROI_PROVIDER_STALL_TIMEOUT_MS.
 */
export function getProviderStallTimeoutMs(): number {
  const envRaw = process.env.MUONROI_PROVIDER_STALL_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 0; // explicit disable
    if (Number.isFinite(n) && n >= 10_000 && n <= 600_000) return Math.floor(n);
  }
  return 120_000;
}

/**
 * No-forward-progress watchdog timeout (ms) for streaming model calls. Distinct
 * from the stall watchdog: the stall watchdog re-arms on ANY stream chunk —
 * including a reasoning model's `reasoning-delta` chunks — so a model stuck in an
 * endless chain-of-thought keeps petting it and it NEVER fires (observed live
 * 2026-07-10: a deepseek-v4-flash sub-agent churned reasoning for 30+ min, 1.4M
 * input tokens, ZERO text/tool output, and the 2-min stall watchdog never tripped
 * because reasoning chunks kept arriving). This second watchdog is petted ONLY on
 * REAL forward progress (a text-delta or a tool-call), so a runaway-reasoning /
 * no-output loop is aborted while a legitimately long reasoning burst that DOES
 * eventually emit text/tools survives. Set generously above a normal reasoning
 * burst. Range 30_000–1_800_000; 0 disables. Default 300_000 (5 min). Env
 * override: MUONROI_PROVIDER_PROGRESS_TIMEOUT_MS.
 */
export function getProviderProgressTimeoutMs(): number {
  const envRaw = process.env.MUONROI_PROVIDER_PROGRESS_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 0; // explicit disable
    if (Number.isFinite(n) && n >= 30_000 && n <= 1_800_000) return Math.floor(n);
  }
  return 300_000;
}

/**
 * Round 5 (G8 HIGH #2): ceiling (ms) for treating "a provider request is in
 * flight, awaiting its first byte" as turn-watchdog liveness — Claude Code
 * parity, no 120s kill of a MAIN model call that is merely slow to first
 * token (z.ai/glm-4.7 TTFT 10.6-11.4s plus retries has been measured to blow
 * past 120s while still genuinely working; session trace showed `stream_start`
 * land 2m19s after a top-level watchdog kill). `tool-engine.ts` re-pings turn
 * progress on an interval for up to this long while awaiting the first
 * `fullStream` part; past it, pinging stops and the ordinary 120s idle rule
 * applies again as a backstop. This is deliberately well ABOVE
 * `getProviderStallTimeoutMs()` (default 120_000, max 600_000): a genuinely
 * dead provider is expected to be caught by that dedicated, re-promptable
 * stall watchdog (own toast + retry) long before this ceiling matters — this
 * is a backstop for "unusually slow but alive", not the primary guard.
 * Range 500–1_800_000 (the low end exists only so tests can scale the whole
 * watchdog down to fast real timers, matching the convention already used by
 * `MUONROI_COMPACTION_PROPOSER_TIMEOUT_MS`); default 600_000 (10 min). Env
 * override: MUONROI_FIRST_TOKEN_TIMEOUT_MS.
 */
export function getFirstTokenTimeoutMs(): number {
  const envRaw = process.env.MUONROI_FIRST_TOKEN_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 500 && n <= 1_800_000) return Math.floor(n);
  }
  return 600_000;
}

/**
 * Round 6 (G8 HIGH A): ceiling (ms) for how long `preStreamPhase`'s periodic
 * turn-progress ping (message-processor.ts) may vouch for a single
 * pre-stream phase. Round 5's ping had NO ceiling — a phase that never
 * settled pinged forever, so a genuinely wedged phase could no longer trip
 * the idle watchdog at all (a regression a refuter caught on round 5's own
 * fix). Past this ceiling, `preStreamPhase` stops pinging — the phase itself
 * is NOT cancelled, only this mechanism's liveness grant for it — and the
 * ordinary idle rule applies again; a `pre-stream.<name>.pingCeiling`
 * breadcrumb records which phase this happened to.
 * Range 500–1_800_000 (low end for fast scaled tests, same convention as the
 * other timeout getters in this file); default 180_000 (3 min). Env
 * override: MUONROI_PRESTREAM_PHASE_MAX_MS.
 */
export function getPrestreamPhaseMaxPingMs(): number {
  const envRaw = process.env.MUONROI_PRESTREAM_PHASE_MAX_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 500 && n <= 1_800_000) return Math.floor(n);
  }
  return 180_000;
}

/**
 * Event-loop block reporting threshold (ms). The monitor
 * (`src/utils/event-loop-monitor.ts`) reports a block when its own tick runs at
 * least this late — evidence that the JS thread was stuck and NO timer could
 * fire, which is why the provider stall watchdogs above cannot see this class
 * of freeze (measured live 2026-07-16: a 304.5s TUI freeze that the 120s stall
 * watchdog only rescued 6.7s AFTER the loop recovered).
 *
 * 2s is well clear of ordinary GC pauses and heavy renders while still catching
 * anything a user would call a freeze. Range 250–60_000; 0 disables.
 * Default 2_000. Env override: MUONROI_LOOP_BLOCK_THRESHOLD_MS.
 */
export function getLoopBlockThresholdMs(): number {
  const envRaw = process.env.MUONROI_LOOP_BLOCK_THRESHOLD_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 0; // explicit disable
    if (Number.isFinite(n) && n >= 250 && n <= 60_000) return Math.floor(n);
  }
  return 2_000;
}

/**
 * Whether to run the rolling CPU profiler (`src/utils/loop-profiler.ts`) so a
 * reported event-loop block comes with the culprit's stack rather than just a
 * duration. OFF by default: continuous V8 sampling costs a little on every
 * session, and this is a diagnostic for a sporadic bug, not a feature. Arm it
 * when hunting a freeze. Env: MUONROI_LOOP_PROFILE=1 (0/unset disables).
 */
export function isLoopProfileEnabled(): boolean {
  const raw = process.env.MUONROI_LOOP_PROFILE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Number of times to AUTOMATICALLY re-issue a streaming model call after the
 * stall watchdog fires WITHOUT any chunk having arrived (a time-to-first-byte
 * "frozen" stall). Some providers (observed: xai/grok-build-0.1) accept a
 * request then never send the first byte, yet a fresh request goes through —
 * a single dead socket, not a down backend. Re-prompting is gated on
 * zero-chunks-this-attempt so it can NEVER restart a turn that already ran
 * tools or emitted text (that would corrupt/duplicate output — the partial-
 * answer rescue path handles those). Each re-prompt waits a short backoff.
 * Range 0–5; 0 restores the legacy "surface the stall, never retry" behaviour.
 * Default 1. Env override: MUONROI_PROVIDER_STALL_RETRIES.
 */
export function getProviderStallRetries(): number {
  const envRaw = process.env.MUONROI_PROVIDER_STALL_RETRIES;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 0 && n <= 5) return Math.floor(n);
  }
  return 1;
}

/**
 * Live-queue steering: when true, a message typed while a turn is streaming is
 * injected into the running turn at the next prepareStep boundary (as a `user`
 * interjection) instead of waiting for the turn to finish and running as a new
 * turn. When false, the legacy deferred-queue behaviour is preserved (the
 * message runs only after the current turn completes). House convention for a
 * default-true boolean knob: only an explicit "0" disables; unset/blank/any
 * other value = enabled. Env override: MUONROI_STEER_INJECTION.
 */
export function getSteerInjectionEnabled(): boolean {
  return process.env.MUONROI_STEER_INJECTION !== "0";
}

/**
 * Phase B3 — threshold (in chars of cumulative message content) above which
 * the sub-agent `prepareStep` compactor rewrites older tool_result parts
 * into short summary stubs. Below the threshold compaction is a no-op.
 * Env override: MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS.
 */
export function getSubAgentCompactThresholdChars(contextWindowTokens?: number): number {
  // Inside an `/ideal` run the absolute 40K-char trigger is a budget (it was
  // lowered from 80K to save money, see below), not a context-window guard. The
  // compactor already takes min(threshold, window × fillRatio × 4), so Infinity
  // leaves exactly the window-relative trigger. With no known window there is
  // nothing else to guard against overflow with, so the absolute value stays.
  if (isIdealRunUnlimited() && typeof contextWindowTokens === "number" && contextWindowTokens > 0) {
    return Number.POSITIVE_INFINITY;
  }
  const envRaw = process.env.MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 20_000 && n <= 500_000) return Math.floor(n);
  }
  // Phase C5 — lowered from 80_000 to 40_000 chars. Evidence from session
  // bcf1f0951567: 88 prepareStep iterations grew billed input to 68K *tokens*
  // (~273K char-equivalent), but the chars-based threshold never fired
  // because each tool result is already capped to 32K chars. Lowering the
  // trigger to 40K chars makes compaction fire ~step 30 instead of never —
  // projected peak ~35K tokens, ~$0.085 saved per equivalent session.
  return 40_000;
}

/**
 * Phase B3 — number of trailing tool turns kept verbatim during sub-agent
 * compaction. Each tool turn = one assistant tool-call + one tool message.
 * Env override: MUONROI_SUBAGENT_COMPACT_KEEP_LAST.
 */
export function getSubAgentCompactKeepLast(): number {
  const envRaw = process.env.MUONROI_SUBAGENT_COMPACT_KEEP_LAST;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 1 && n <= 20) return Math.floor(n);
  }
  return 3;
}

/**
 * Phase B4 — threshold (in chars of cumulative message content) above which
 * the top-level `prepareStep` compactor rewrites older tool_result parts
 * into short summary stubs. Higher than the sub-agent default because
 * top-level loops typically carry more useful early context.
 * Env override: MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS.
 */
/** Optional model-window fraction for in-turn compaction. */
export function getTopLevelCompactWindowFraction(): number | undefined {
  const fraction = Number(process.env.MUONROI_TOP_LEVEL_COMPACT_WINDOW_FRACTION);
  return Number.isFinite(fraction) && fraction >= 0.05 && fraction <= 0.5 ? fraction : undefined;
}

export function getTopLevelCompactThresholdChars(contextWindowTokens?: number): number {
  // Inside `/ideal` only the window-relative part applies (35% of the real
  // window, in chars). The 200K-char absolute cap below is a budget that makes a
  // large-window model compact long before its window is under any pressure.
  if (isIdealRunUnlimited() && contextWindowTokens && contextWindowTokens > 0) {
    return Math.floor(contextWindowTokens * 4 * 0.35);
  }
  const envRaw = process.env.MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 10_000 && n <= 1_500_000) return Math.floor(n);
  }
  // For small-context models (e.g. DeepSeek 64K), scale threshold proportionally
  // to prevent linear token growth during tool loops. A model with 64K context
  // gets threshold = 64000 * 4 * 0.35 = 89,600 chars (~22K tokens = 35% of window).
  // Use the full model-relative threshold for large context windows.
  if (contextWindowTokens && contextWindowTokens > 0) {
    const configuredFraction = getTopLevelCompactWindowFraction();
    if (configuredFraction !== undefined) return Math.floor(contextWindowTokens * 4 * configuredFraction);
    const dynamicThreshold = Math.floor(contextWindowTokens * 4 * 0.35);
    return contextWindowTokens > 200_000 ? dynamicThreshold : Math.min(200_000, dynamicThreshold);
  }
  return 200_000;
}

/**
 * The context window compaction should plan against for a turn.
 *
 * A sub-session clamps it to 45K tokens regardless of the model's real window
 * (tool-engine.ts) — a budget, not a guard: a 256K model would compact as if it
 * could only hold 45K. Inside an `/ideal` run (user decision: no limits) the real
 * window is used. Normal chat is unchanged.
 */
export function effectiveCompactionWindowTokens(contextWindowTokens: number, isSubSession: boolean): number {
  if (!(contextWindowTokens > 0)) return 0;
  if (isSubSession && !isIdealRunUnlimited()) return Math.min(45_000, contextWindowTokens);
  return contextWindowTokens;
}

/**
 * Compaction hysteresis factor for the top-level loop. Once B4 compaction has
 * fired within a turn, the compacted prefix is FROZEN and only new messages are
 * appended (keeping the provider prompt-cache prefix byte-stable) until the
 * cumulative size grows past `lastTriggerChars * factor` — then it re-compacts.
 *
 * Why: measured on session 1afb2728e67a — a 24-step turn re-ran compaction every
 * step, and each step's sliding keepLast boundary flipped one more tool result
 * verbatim→stub, breaking the cache prefix at that position. 63% of that
 * session's FRESH input came from 5 such compaction-induced cache breaks.
 * Holding the boundary between compactions trades a higher peak input for far
 * fewer cache-break re-bills.
 *
 * Range 1.0–3.0. Default 1.15 (re-compact at +15% growth). `1.0` or env `0`
 * disables hysteresis → legacy per-step compaction.
 * Env override: MUONROI_COMPACT_HYSTERESIS.
 */
export function getTopLevelCompactHysteresis(): number {
  const envRaw = process.env.MUONROI_COMPACT_HYSTERESIS;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n === 0) return 1.0; // explicit disable
    if (Number.isFinite(n) && n >= 1.0 && n <= 3.0) return n;
  }
  return 1.15;
}

/**
 * Phase B4 — number of trailing tool turns kept verbatim during top-level
 * compaction. Higher than sub-agent default because top-level agents make
 * decisions across longer horizons.
 * Env override: MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST.
 */
export function getTopLevelCompactKeepLast(contextWindowTokens?: number): number {
  const envRaw = process.env.MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 1 && n <= 30) return Math.floor(n);
  }
  // Small-context models (< 100K tokens) benefit from keeping fewer trailing
  // turns — each verbatim turn with tool results + reasoning tokens costs
  // 5-15K tokens. Reduce from 5 to 3 for small windows.
  if (contextWindowTokens && contextWindowTokens < 100_000) {
    return 3;
  }
  return 5;
}

/**
 * O2 — byte budget for the verbatim tail (last keepLast turns) in top-level B4
 * compaction. The keepLast shrink is otherwise fill-ratio based, so on a
 * large-context model a read-heavy tail stays verbatim at ~50% fill, pinning
 * each tool round at 60-80K input (measured on July-8 sessions). This caps the
 * tail's actual chars, shrinking keepLast further (floor 2) when the kept tool
 * results are large. 0 disables. Env: MUONROI_TOP_LEVEL_COMPACT_TAIL_BUDGET_CHARS.
 */
export function getTopLevelCompactTailBudgetChars(contextWindowTokens?: number): number {
  // Inside `/ideal` only the window-relative part applies (a tail of up to 20% of
  // the real window, in chars). The 50K-char absolute default is a cost budget
  // ("~7K tokens/call saved") that trims the verbatim tail even when the window
  // has room. With no known window there is nothing to size it against: off.
  if (isIdealRunUnlimited()) {
    return contextWindowTokens && contextWindowTokens > 0 ? Math.floor(contextWindowTokens * 4 * 0.2) : 0;
  }
  const envRaw = process.env.MUONROI_TOP_LEVEL_COMPACT_TAIL_BUDGET_CHARS;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const n = Number(envRaw);
    // 0 = explicit disable; otherwise clamp to a sane floor so a fat-fingered
    // tiny value can't stub away all recent context.
    if (Number.isFinite(n) && n === 0) return 0;
    if (Number.isFinite(n) && n >= 20_000 && n <= 1_000_000) return Math.floor(n);
  }
  // Default 50K chars (~12.5K tokens). Chosen from a deterministic measurement:
  // on a realistic read-heavy turn the keepLast=5 verbatim tail is ~70-100K
  // chars, so a looser budget (e.g. 120K) never bites (no-op). 50K shrinks the
  // effective tail to ~3 turns on heavy turns (matching the sub-agent keepLast
  // default) — ~7K tokens/call saved — while high-value results stay verbatim
  // and light turns (below the 200K compaction threshold) are untouched. For
  // small windows, scale to ~20% of the window so the tail can't dominate.
  if (contextWindowTokens && contextWindowTokens > 0) {
    return Math.min(50_000, Math.floor(contextWindowTokens * 4 * 0.2));
  }
  return 50_000;
}

/**
 * Per-turn cap on cumulative tool-output chars inside the top-level
 * orchestrator agentic loop. Same tiered compression as the sub-agent cap,
 * higher default so single-tool turns are unaffected. Env override:
 * MUONROI_TOP_LEVEL_TOOL_BUDGET_CHARS.
 */
export function getTopLevelToolBudgetChars(maxRounds?: number, contextWindowTokens?: number): number {
  // No budget inside an `/ideal` run (user decision: no limits). The small-window
  // branch below describes itself as a window guard, but the counter it feeds
  // only ever GROWS — compaction removes old results from the model's view and
  // never decrements it — so it trims new results even when the window has room.
  // Fitting the real window is compaction's job (getTopLevelCompactThresholdChars,
  // pre-stream compaction, overflow recovery), all of which stay in force.
  if (isIdealRunUnlimited()) return Number.POSITIVE_INFINITY;
  const envRaw = process.env.MUONROI_TOP_LEVEL_TOOL_BUDGET_CHARS;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 50_000 && n <= 10_000_000) return Math.floor(n);
  }
  const val = loadUserSettings().topLevelToolBudgetChars;
  if (typeof val === "number" && val >= 50_000 && val <= 10_000_000) return Math.floor(val);

  // Dynamically scale default based on maxRounds relative to default base (40)
  const baseRounds = 40;
  const scale = maxRounds && maxRounds > baseRounds ? maxRounds / baseRounds : 1;
  const baseDefault = Math.floor(400_000 * scale);
  // For small-context models (e.g. DeepSeek 64K), scale the budget to 60% of
  // the context window in chars so tiered compression kicks in before the
  // cumulative tool output exceeds what the model can hold in context.
  if (contextWindowTokens && contextWindowTokens > 0 && contextWindowTokens < 200_000) {
    const windowBudget = Math.floor(contextWindowTokens * 4 * 0.6);
    return Math.min(baseDefault, Math.max(50_000, windowBudget));
  }
  return baseDefault;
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

export type SandboxMode = "off" | "shuru";

export interface SandboxSecretConfig {
  name: string;
  fromEnv: string;
  hosts: string[];
}

export interface SandboxSettings {
  allowNet?: boolean;
  allowedHosts?: string[];
  ports?: string[];
  cpus?: number;
  memory?: number;
  diskSize?: number;
  secrets?: SandboxSecretConfig[];
  from?: string;
  allowEphemeralInstall?: boolean;
  guestWorkdir?: string;
  syncHostWorkspace?: boolean;
  verifyBaseFrom?: string;
  shellInit?: string[];
  hostBrowserCommandsOnHost?: boolean;
}

export function getCurrentSandboxMode(): SandboxMode {
  return "off";
}

export function getCurrentSandboxSettings(): SandboxSettings {
  return {};
}

function normalizeSecretConfig(raw: unknown): SandboxSecretConfig | null {
  if (!isNonNullObject(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const fromEnv = typeof raw.fromEnv === "string" ? raw.fromEnv.trim() : "";
  const hosts = Array.isArray(raw.hosts)
    ? raw.hosts.filter((h): h is string => typeof h === "string" && h.trim() !== "")
    : [];
  if (!name || !fromEnv) return null;
  return { name, fromEnv, hosts };
}

export function normalizeSandboxSettings(raw: unknown): SandboxSettings {
  if (!isNonNullObject(raw)) return {};
  const result: SandboxSettings = {};

  if (typeof raw.allowNet === "boolean") result.allowNet = raw.allowNet;
  if (Array.isArray(raw.allowedHosts)) {
    const hosts = raw.allowedHosts.filter((h): h is string => typeof h === "string" && h.trim() !== "");
    if (hosts.length > 0) result.allowedHosts = hosts;
  }
  if (Array.isArray(raw.ports)) {
    const ports = raw.ports.filter((p): p is string => typeof p === "string" && /^\d+:\d+$/.test(p.trim()));
    if (ports.length > 0) result.ports = ports;
  }
  if (typeof raw.cpus === "number" && raw.cpus > 0) result.cpus = raw.cpus;
  if (typeof raw.memory === "number" && raw.memory > 0) result.memory = raw.memory;
  if (typeof raw.diskSize === "number" && raw.diskSize > 0) result.diskSize = raw.diskSize;
  if (Array.isArray(raw.secrets)) {
    const secrets = raw.secrets.map(normalizeSecretConfig).filter((s): s is SandboxSecretConfig => s !== null);
    if (secrets.length > 0) result.secrets = secrets;
  }
  if (typeof raw.from === "string" && raw.from.trim()) result.from = raw.from.trim();
  if (typeof raw.verifyBaseFrom === "string" && raw.verifyBaseFrom.trim())
    result.verifyBaseFrom = raw.verifyBaseFrom.trim();
  if (typeof raw.allowEphemeralInstall === "boolean") result.allowEphemeralInstall = raw.allowEphemeralInstall;
  if (typeof raw.syncHostWorkspace === "boolean") result.syncHostWorkspace = raw.syncHostWorkspace;
  if (typeof raw.guestWorkdir === "string" && raw.guestWorkdir.trim()) result.guestWorkdir = raw.guestWorkdir.trim();
  if (Array.isArray(raw.shellInit)) {
    const shellInit = raw.shellInit.filter((line): line is string => typeof line === "string" && line.trim() !== "");
    if (shellInit.length > 0) result.shellInit = shellInit;
  }
  if (typeof raw.hostBrowserCommandsOnHost === "boolean")
    result.hostBrowserCommandsOnHost = raw.hostBrowserCommandsOnHost;

  return result;
}

export function mergeSandboxSettings(
  base: SandboxSettings | undefined,
  override: SandboxSettings | undefined,
): SandboxSettings {
  if (!base && !override) return {};
  if (!base) return { ...override };
  if (!override) return { ...base };
  return {
    allowNet: override.allowNet ?? base.allowNet,
    allowedHosts: override.allowedHosts ?? base.allowedHosts,
    ports: override.ports ?? base.ports,
    cpus: override.cpus ?? base.cpus,
    memory: override.memory ?? base.memory,
    diskSize: override.diskSize ?? base.diskSize,
    secrets: override.secrets ?? base.secrets,
    from: override.from ?? base.from,
    allowEphemeralInstall: override.allowEphemeralInstall ?? base.allowEphemeralInstall,
    guestWorkdir: override.guestWorkdir ?? base.guestWorkdir,
    syncHostWorkspace: override.syncHostWorkspace ?? base.syncHostWorkspace,
    verifyBaseFrom: override.verifyBaseFrom ?? base.verifyBaseFrom,
    shellInit: override.shellInit ?? base.shellInit,
    hostBrowserCommandsOnHost: override.hostBrowserCommandsOnHost ?? base.hostBrowserCommandsOnHost,
  };
}

export function normalizeSandboxMode(value: unknown): SandboxMode {
  return value === "shuru" ? "shuru" : "off";
}
