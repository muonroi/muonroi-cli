import * as fs from "fs";
import * as path from "path";
import type { HooksConfig } from "../hooks/types";
import type {
  LspBuiltInServerId,
  LspBuiltInServerSettings,
  LspCustomServerConfig,
  LspSettings,
  NormalizedLspSettings,
} from "../lsp/types";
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
import { muonroiHome } from "./muonroi-home.js";
import { normalizeShellSettings, type ShellSettings } from "./shell";

export type ModelRole = "leader" | "implement" | "verify" | "research";
export type RoutingMode = "fixed" | "auto" | "suggest";

export type PeakHourMode = "downgrade" | "switch";

export interface PeakHourPolicy {
  /** Default true — peak-hour routing active. */
  enabled?: boolean;
  /**
   * downgrade: same-provider only (per catalog provider_policies.peak_hour).
   * switch: try catalog switch_fallback_providers first.
   * Default: switch.
   */
  mode?: PeakHourMode;
}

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

export type TelegramStreamingMode = "off" | "partial";
export type CouncilExperienceMode = "off" | "advisory" | "enforcing";

const DEFAULT_LSP_SETTINGS: NormalizedLspSettings = {
  enabled: true,
  tool: true,
  autoInstall: true,
  startupTimeoutMs: 30_000,
  requestTimeoutMs: 30_000,
  diagnosticsDebounceMs: 200,
  builtins: {},
  servers: [],
};

export interface TelegramAudioInputSettings {
  /** Enable Telegram voice/audio transcription before sending text to the agent. Default: true. */
  enabled?: boolean;
  /** Language code (e.g. `en`, `fr`) forwarded to the STT endpoint. Default: en. */
  language?: string;
}

export interface TelegramSettings {
  botToken?: string;
  approvedUserIds?: number[];
  sessionsByUserId?: Record<string, string>;
  /** Live preview while generating. Default: partial (send + edit). Use `off` for buffer-then-send only. */
  streaming?: TelegramStreamingMode;
  /** Send `typing` chat action on an interval while the agent runs. Default: true. */
  typingIndicator?: boolean;
  /** Reserved: Bot API `sendMessageDraft` for private DMs (not implemented yet). */
  nativeDrafts?: boolean;
  audioInput?: TelegramAudioInputSettings;
}

export type McpRemoteTransport = "http" | "sse";

export interface McpServerConfig {
  id: string;
  label: string;
  enabled: boolean;
  transport: McpRemoteTransport | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpSettings {
  servers?: McpServerConfig[];
}

export interface CustomSubagentConfig {
  name: string;
  model: string;
  instruction: string;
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

export interface ProviderKeyConfig {
  /**
   * Optional: keys live in the env-store (`~/.muonroi-cli/.env`) since
   * `keysMigratedToEnv`. A provider entry that only sets `baseURL` (pointing at
   * a third-party gateway) is a valid, complete config.
   */
  apiKey?: string;
  baseURL?: string;
  /** Anthropic workspace selection for API keys that are not workspace-scoped. */
  workspaceId?: string;
}

export interface RateLimitOverride {
  concurrency?: number;
  requests_per_minute?: number;
  tokens_per_minute?: number;
}

export interface UserSettings {
  /** Explicit user-selected default; absent means safe. CLI --permission overrides it. */
  permissionMode?: import("./permission-mode.js").PermissionMode;
  apiKey?: string;
  /**
   * One-time guard: true once legacy keychain/settings API keys have been
   * migrated into the env-store (`~/.muonroi-cli/.env`). See
   * `migrateLegacyKeysToEnv` in src/providers/keychain.ts.
   */
  keysMigratedToEnv?: boolean;
  defaultModel?: string;
  /**
   * Preferred provider. When set, the splash/config UI hides the model
   * picker and the router picks the model from this provider's catalog
   * (first balanced model, falling back to fast/premium). The legacy
   * defaultModel field stays as the hard pin for legacy paths.
   */
  defaultProvider?: ProviderId;
  /** When true, the agent prioritizes task completion over strict runaway safety caps. */
  agentFirst?: boolean;
  /** Custom soft limit on the number of tool execution steps before pausing. */
  maxToolRounds?: number;
  /**
   * Host autopilot of an orchestrator-role `/ideal` run (orchestrator/ideal-autopilot.ts):
   * after a turn ends with the root goal still open, the host starts the next
   * turn itself. Env `MUONROI_IDEAL_AUTOPILOT*` overrides each field.
   */
  idealAutopilot?: import("../orchestrator/ideal-autopilot.js").IdealAutopilotSettings;
  /** Custom hard limit on the number of tool execution steps per turn. */
  hardMaxToolRounds?: number;
  /** Custom limit on the number of LLM call round-trips allowed in a single turn. */
  maxLlmCallsPerTurn?: number;
  /** Shell used by the bash tool. On Windows, defaults to Git Bash when present. */
  shell?: ShellSettings;
  /**
   * Per-account provider rate limits, overriding the catalog's `rate_limits`.
   * Provider limits depend on the account's tier (StepFun V0 allows 10 RPM, a
   * higher tier 100), so the catalog can only hold one tier's numbers. Keyed by
   * model id or provider id — a model-id entry wins; each field overrides only
   * itself. Same snake_case shape as the model catalog API, e.g.
   * `{"stepfun": {"requests_per_minute": 10}}`.
   */
  rateLimitOverrides?: Record<string, RateLimitOverride>;
  lsp?: LspSettings;
  reasoningEffortByModel?: Record<string, ReasoningEffort>;
  telegram?: TelegramSettings;
  mcp?: McpSettings;
  subAgents?: CustomSubagentConfig[];
  hooks?: HooksConfig;
  modeModels?: Partial<Record<AgentMode, string>>;
  ecosystem?: { name: string; patterns: string[] };
  autoCompactAfterTurn?: boolean;
  /** Minimum % of context window to trigger post-turn auto-compact (default 0.25 = 25%, range 0.05-0.50). */
  autoCompactThresholdPct?: number;
  /** Minimum new tokens accumulated since the last compaction before another
   *  post-turn compaction may fire. Prevents cache-reset thrash. Default 20000. */
  autoCompactMinNewTokens?: number;
  /** Absolute-token cap applied on top of the window-relative auto-compact
   *  trigger: effective floor = min(window × thresholdPct, this). Bounds
   *  large-window models from carrying huge uncached tool-history. Default
   *  80000; 0 disables the cap. Env: MUONROI_AUTO_COMPACT_ABS_FLOOR. */
  autoCompactAbsoluteFloorTokens?: number;
  roleModels?: Partial<Record<ModelRole, string>>;
  councilRounds?: number;
  /**
   * Per-council spend budget in USD. Once a council's accumulated spend passes it,
   * optional work (extra rounds, round extensions, mid-debate research, the
   * grounding-verify pass) is skipped and the council goes straight to synthesis.
   * Default 2.50; 0 disables. Env: MUONROI_COUNCIL_MAX_USD.
   */
  councilMaxUsd?: number;
  /** Allow the leader model to request council using convene_council. */
  autoCouncil?: boolean;
  /** Legacy PIL trigger setting, retained for settings compatibility only. */
  autoCouncilConfidence?: number;
  /** Minimum configured roles before offering model-owned council. Default 2. */
  autoCouncilMinRoles?: number;
  /** Legacy automatic-entry interview setting; main asks through ask_user. */
  autoCouncilClarify?: boolean;
  /** Legacy PIL trigger setting; reasoning models now decide council themselves. */
  autoCouncilSkipReasoning?: boolean;
  councilPreferMultiProvider?: boolean;
  /** EE involvement level in council debates. Default: advisory. CQ-19. */
  councilExperienceMode?: CouncilExperienceMode;
  /**
   * Cost-aware council sub-task routing. When true (default), trivial leader
   * sub-tasks (research-need decision, round summary, evaluation JSON parse,
   * clarification question gen, spec synthesis) drop down to a cheaper
   * fast/balanced tier model on the SAME provider, with fallback to the
   * leader model when no cheaper model is reachable.
   *
   * Final synthesis and debate-plan ALWAYS use the leader model — those
   * decide structure and quality, not throughput.
   */
  councilCostAware?: boolean;
  /**
   * Language the council debate is conducted in (Feature B). The chosen language
   * IS the debate language — no separate translate-back pass, so no extra LLM
   * rounds. Values:
   *   - "auto" (default) — debate + conclusion follow the language of the user's
   *     prompt/brief (they type Vietnamese → the debate runs in Vietnamese).
   *   - "english" — force the historical English-only debate (citation tags,
   *     JSON, cross-turn citations stay maximally machine-stable).
   *   - any other free-text locale label (e.g. "vietnamese", "日本語") — pin the
   *     debate to that language regardless of the prompt's language.
   * Citation tags, JSON keys, the `type` field, code identifiers, and STACK LOCK
   * technology names always stay verbatim English regardless of this setting.
   */
  councilLanguage?: string;
  /** Set true after the user has been prompted (or skipped) the web-research onboarding. */
  webResearchPrompted?: boolean;
  /** Set true after the user has been prompted (or skipped) the first-run Experience Engine setup. */
  eeSetupPrompted?: boolean;
  /**
   * EE connect nudge state (replaces the one-shot eeSetupPrompted trap for the
   * re-offer path): `connectedAt` is set on a successful connect; a skip /
   * "Not now" sets `snoozeRemaining` so the card re-surfaces after that many
   * interactive sessions instead of never. See src/ee/ee-connect.ts.
   */
  eeSetup?: { connectedAt?: string; snoozeRemaining?: number };
  /**
   * First-run LSP language onboarding state (mirrors `eeSetup`): `configuredAt`
   * is set once the user confirms the language picker; a skip / esc sets
   * `snoozeRemaining` so the card re-surfaces after that many interactive
   * sessions instead of never. See src/lsp/lsp-setup-onboarding.ts.
   */
  lspSetup?: { configuredAt?: string; snoozeRemaining?: number };
  /**
   * Unix ms timestamp of the last npm-registry update check. Used to throttle
   * checkForUpdate to once per day so the CLI never spams the registry on
   * every launch.
   */
  lastUpdateCheck?: number;
  /**
   * When true, the TUI skips the "Update available — install now?" modal and
   * runs the update silently when a newer version is detected. Defaults to
   * false (interactive prompt).
   */
  autoUpdate?: boolean;
  providers?: {
    anthropic?: ProviderKeyConfig;
    openai?: ProviderKeyConfig;
    deepseek?: ProviderKeyConfig;
    xai?: ProviderKeyConfig;
    ollama?: { baseURL?: string };
    zai?: ProviderKeyConfig;
    "opencode-go"?: ProviderKeyConfig;
    stepfun?: ProviderKeyConfig;
  };
  /**
   * Declarative third-party / proxy providers, keyed by name. Validated by
   * src/providers/custom/config.ts (invalid entries are skipped with a warning).
   */
  customProviders?: Record<
    string,
    {
      protocol: "openai-chat" | "openai-responses" | "anthropic";
      baseURL: string;
      apiKeyEnv: string;
      models: string[] | "discover";
      contextWindow?: Record<string, number>;
    }
  >;
  /** Providers the user has explicitly disabled in the model picker (still configured but hidden). */
  disabledProviders?: ProviderId[];
  /** Models the user has explicitly disabled in the model picker. Migration: missing field -> empty array. */
  disabledModels?: string[];
  /**
   * BB-aware EE context injection in /ideal CB-1 council prompts.
   * When false, fetchBBContext returns empty immediately — no network call, no telemetry.
   * Default: true.
   */
  eeBBContext?: boolean;
  /**
   * Ecosystem-aware bias for /ideal discovery + council + research prompts.
   * When true, leader recommendations, debate stances, and research lenses all
   * frame the answer around Muonroi ecosystem packages (BB, templates,
   * agent-harness-*) instead of generic options like "Node.js + Express".
   * Set to false to use muonroi-cli for projects outside the Muonroi ecosystem.
   * Default: true.
   */
  discoveryEcosystemBias?: boolean;
  /** Step-aware model routing: downgrade to cheaper model for tool-execution steps. */
  stepRouter?: {
    /** Enable step-aware routing. Default: true. */
    enabled?: boolean;
    /** Tier to use for tool-execution steps. Default: "fast". */
    toolExecutionTier?: "fast" | "balanced";
    /** Switch back to premium for final synthesis. Default: false. */
    premiumSynthesis?: boolean;
  };
  /**
   * Peak-hour routing for Z.ai (14:00–18:00 UTC+8 per docs) and DeepSeek
   * (pro→flash downgrade in the same window to ease concurrency pressure).
   */
  peakHourPolicy?: PeakHourPolicy;
  /**
   * Reporter auto-fire settings (B2).
   * Controls whether the reporter posts to Discord automatically on sprint
   * lifecycle events (sprint done, plan committed, halt).
   */
  reporter?: {
    /**
     * Enable automatic Discord posts on sprint lifecycle events.
     * Default: false (opt-in, to avoid accidental Discord spam on first ship).
     */
    autoFire?: boolean;
  };
  /**
   * Maximum cumulative chars of tool output a `task` sub-agent may receive
   * before its tool results get progressively trimmed (then stubbed out).
   * Prevents one sub-agent from accumulating 500k+ billed input tokens via
   * unbounded read_file/grep loops. Default 120_000 (~30k tokens). Range
   * 20_000–600_000.
   */
  subAgentBudgetChars?: number;
  /**
   * Opt-in extra instruction filenames, Codex `project_doc_fallback_filenames`
   * parity. Default empty: only `AGENTS.override.md` / `AGENTS.md` are read
   * (owner decision — one file, like Codex). Each project directory from the
   * git root down to cwd contributes at most ONE file: the first that exists of
   * `AGENTS.override.md`, `AGENTS.md`, then these names in order. Example:
   * `["CLAUDE.md"]` makes a directory with no AGENTS.md fall back to its
   * CLAUDE.md. Entries that are not a bare filename are ignored.
   */
  projectDocFallbackFilenames?: string[];
  /**
   * Total byte budget for PROJECT instruction files (git root → cwd), Codex
   * `project_doc_max_bytes` parity. Default 32768. The file that crosses the
   * budget is truncated and later files are dropped; `0` disables project
   * instructions entirely. The global `~/.muonroi-cli/AGENTS.md` is not counted.
   */
  projectDocMaxBytes?: number;
  /**
   * Cumulative tool-output budget for the TOP-LEVEL orchestrator tool loop
   * (the agentic streamText loop in runTurn, separate from sub-agents).
   * Same tiered compression as the sub-agent cap, but with a larger
   * default so casual single-tool turns are unaffected. Range
   * 50_000–1_500_000. Env override: MUONROI_TOP_LEVEL_TOOL_BUDGET_CHARS.
   * Default 400_000 (~100k tokens).
   */
  topLevelToolBudgetChars?: number;
  /**
   * Router tier-promotion cap. The session's default model is treated as the
   * user's cost ceiling: the EE router may DOWNGRADE per turn (cheaper model)
   * but may not promote to a HIGHER tier than this setting allows without an
   * explicit opt-in.
   *
   * - `"off"`: never promote beyond the default model's own tier.
   * - `"balanced"` (default): allow promotion up to balanced, never premium.
   *   Routine tasks the EE brain over-classifies as premium get clamped to
   *   balanced (or to the default model when the provider has no balanced
   *   option — e.g. DeepSeek native only has fast + premium).
   * - `"any"`: restore legacy behavior (router may promote to any tier).
   *
   * Evidence: session 89b34ce9a4e8 — default deepseek-v4-flash (fast tier),
   * stored session.model=flash, but EE warm path returned premium for a
   * routine "check và commit files" task → 47/47 turns silently ran on
   * deepseek-v4-pro ($0.353) instead of flash (~$0.06). The per-turn routing
   * override never flowed through setModel so the sessions row stayed flash
   * ("session.model lie"). Default cap="balanced" prevents that silent leak.
   */
  routingPromoteMax?: "off" | "balanced" | "any";
  /**
   * Router tier-demotion floor, the counterpart of `routingPromoteMax`. The router
   * may serve a cheaper tier than the session model down to this tier when the
   * turn does not need more (chitchat, docs, a task that succeeded on a lower tier
   * before). "off" keeps the session model as the floor (never demote).
   * Default "fast".
   */
  routingDemoteMin?: "off" | "fast" | "balanced";
  /** Main-turn routing policy; project pins retain precedence over user defaults. */
  routingMode?: RoutingMode;
}

export interface ProjectSettings {
  model?: string;
  /** Explicit opt-in: auto/suggest treat model as a baseline instead of a pin. */
  routingMode?: RoutingMode;
  shell?: ShellSettings;
  lsp?: LspSettings;
  /**
   * Relocate FLOW planning state (`STATE.md`, `config.json`, `phases/`, …) out
   * of `.planning/` at the repo root. Some repos already use `.planning/` for
   * their own unrelated plan folders (e.g. a Shipd/Olympus challenge repo),
   * so every session writing FLOW state there litters the working tree.
   * Absolute, or relative to the repo root. See `workflow/paths.ts` `planningRoot`.
   * Env override: `MUONROI_STATE_DIR` (wins over this setting).
   */
  stateDir?: string;
  /**
   * Per-project opt-out for the deterministic "task done -> commit" auto-commit
   * (see `orchestrator/auto-commit.ts`). Only a disable is honoured here — a
   * committed repo file can never turn auto-commit ON for a user who disabled
   * it. `false` disables both the end-of-turn auto-commit and the `git_commit`
   * tool; `MUONROI_AUTO_COMMIT=0` still works as the existing env-level
   * opt-out and takes priority.
   */
  autoCommit?: boolean;
  /**
   * Opt-in: give the FIRST turn of a session the full tool set even when
   * PIL classifies it as chitchat/direct-answer (which would otherwise give
   * it zero, or read-only-only, tools). For a project whose own
   * AGENTS.md requires a tool call unconditionally at session
   * start (e.g. a framework's "run this briefing script first"), a
   * tool-less first turn leaves the model unable to follow that instruction
   * — see `orchestrator/tool-engine.ts`'s `selectRawToolSet`.
   *
   * Explicit opt-in, not automatic on "this project has an instructions
   * file": giving every project with an AGENTS.md the full tool
   * set on turn 1 is a real cost/latency change (more tool schemas in the
   * first prompt) for every user of this CLI, most of whom have no
   * session-start-script requirement at all. Default `false` — unset means
   * unchanged behaviour.
   */
  firstTurnTools?: boolean;
  /**
   * Round 9 (HR8, owner correction to round 2's G3): the project `model` pin
   * is the MAIN session's instruction only. Round 2 made
   * `SPAWN_SUB_SESSION` children and delegated sub-agents (any
   * `resolveModelForTask` call for a non-"compact" task) inherit that SAME
   * pin — the owner's framework wants the orchestrator tier (main session)
   * and worker tier (sub-sessions/sub-agents) to potentially run DIFFERENT
   * models, e.g. an expensive reasoning model for the main session and a
   * cheaper one for delegated work. When set, a non-empty `subAgentModel`
   * is what sub-sessions/sub-agents use instead of the main `model` pin;
   * when unset, behaviour is unchanged (sub-sessions/sub-agents inherit
   * `model` exactly as round 2 left it). Never applies to `compact` tasks
   * (compaction/summarization always route independently — see
   * `resolveModelForTask`'s `opts.pinned` gate).
   */
  subAgentModel?: string;
  /**
   * Round 12 (G15) — a router `SPAWN_SUB_SESSION` decision (or reactive
   * escalation from a tool-heavy prior turn) hands the user's RAW request to
   * a WORKER-tier child with a generic "you have full access to tools,
   * satisfy the user's request" overlay. For a project whose OWN framework
   * requires the orchestrator-tier session itself to map the request to a
   * stage/workflow, write a brief, and hold judgement across the whole task
   * (not just delegate and disappear), that hand-off is a real behavioural
   * break: the main model never sees the turn again, so there is no
   * orchestrator step at all for that turn. Measured live: session
   * 94bf4fe19937 forked to a sub-session that skipped every framework step
   * (no stage mapping, no plan, no brief) and started editing a solution
   * file directly, in violation of an explicit "tell me the plan before you
   * change anything" instruction from the SAME turn.
   *
   * Default `true` (today's behaviour, unchanged) — every project that has
   * not set this in `.muonroi-cli/settings.json` keeps forking/resuming
   * sub-sessions exactly as before. `false` keeps the CURRENT turn on the
   * main session, on the main model: neither a router `SPAWN_SUB_SESSION`
   * decision nor reactive escalation forks or resumes a child for it. The
   * main session still has its `task`/`delegate` tools for delegating work
   * explicitly (those already honour `subAgentModel`, unaffected by this
   * setting) — this only removes the IMPLICIT, invisible hand-off of the
   * whole turn. `ROTATE_SESSION` / context-rotation is a distinct mechanism
   * (anti-mù compaction, not delegation) and is unaffected either way.
   */
  routerSubSessions?: boolean;
}

function getUserSettingsPath(): string {
  return path.join(muonroiHome(), "user-settings.json");
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/** `missing`: no file (ENOENT). `failed`: the file exists but could not be read or parsed. */
type JsonRead<T> = { kind: "ok"; value: T } | { kind: "missing" } | { kind: "failed"; error: unknown };

function readJsonFile<T>(filePath: string): JsonRead<T> {
  const RETRIES = 5;
  let lastErr: unknown;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      if (!fs.existsSync(filePath)) return { kind: "missing" };
      return { kind: "ok", value: JSON.parse(fs.readFileSync(filePath, "utf-8")) as T };
    } catch (err) {
      lastErr = err;
      const code = (err as any)?.code;
      if (code === "ENOENT") return { kind: "missing" };
      if (code !== "EBUSY" && code !== "EPERM" && !(err instanceof SyntaxError)) break;
      logger.warn(
        "cli",
        `Lock contention or syntax error reading ${path.basename(filePath)}, retrying (attempt ${attempt + 1}/${RETRIES})`,
        { error: err },
      );
      // Spin wait briefly to let the lock release or the write complete
      const end = Date.now() + 20 * (attempt + 1);
      while (Date.now() < end) {
        // busy wait
      }
    }
  }
  logger.error("cli", `[settings] cannot read ${filePath}: ${errorMessage(lastErr)}`, { error: lastErr });
  return { kind: "failed", error: lastErr };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readJson<T>(filePath: string): T | null {
  const read = readJsonFile<T>(filePath);
  return read.kind === "ok" ? read.value : null;
}

/**
 * The current content a read-modify-write save merges into. A file that exists but cannot be read or
 * parsed is never treated as empty: saving the partial update over it would drop every other setting.
 */
function readJsonForSave<T>(filePath: string): T | null {
  const read = readJsonFile<T>(filePath);
  if (read.kind === "ok") return read.value;
  if (read.kind === "missing") return null;
  throw new Error(
    `Refusing to save settings: ${filePath} exists but cannot be read (${errorMessage(read.error)}). ` +
      "Fix the file or move it aside, then retry.",
  );
}

let tmpCounter = 0;

/** Writes through a temp file in the same directory, then renames it over the target (atomic replace). */
function writeJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const serialized = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (cleanupErr) {
      logger.error("cli", `[settings] cannot remove temp file ${tmpPath}: ${errorMessage(cleanupErr)}`, {
        error: cleanupErr,
      });
    }
    throw err;
  }
}

function renameWithRetry(from: string, to: string): void {
  const RETRIES = 5;
  let lastErr: unknown;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as any)?.code;
      if (code !== "EBUSY" && code !== "EPERM") throw err;
      logger.warn("cli", `Lock contention writing ${path.basename(to)}, retrying (attempt ${attempt + 1}/${RETRIES})`, {
        error: err,
      });
      const end = Date.now() + 20 * (attempt + 1);
      while (Date.now() < end) {
        // busy wait
      }
    }
  }
  throw lastErr;
}

/**
 * Ensure the CLI's own project-local footprint (`.muonroi-cli/`) is gitignored
 * in `cwd`, so it is never swept into a commit by `git add -A`. The directory
 * can hold provider API keys and sandbox secrets in `settings.json` /
 * `environment.json`; a real session committed it to a public repo. We add the
 * entry only inside an actual git repo (a `.git` dir/file present) to avoid
 * littering `.gitignore` into arbitrary directories. Idempotent and silent on
 * any I/O error — protection is best-effort and must never break the workflow.
 */
export function ensureFootprintGitignored(cwd: string = process.cwd()): void {
  const ENTRY = ".muonroi-cli/";
  try {
    if (!fs.existsSync(path.join(cwd, ".git"))) return; // not a git repo — skip
    const gitignorePath = path.join(cwd, ".gitignore");
    let content = "";
    if (fs.existsSync(gitignorePath)) {
      content = fs.readFileSync(gitignorePath, "utf-8");
      // Already covered by an exact or directory entry (`.muonroi-cli` or
      // `.muonroi-cli/`). Avoid matching unrelated lines via line-exact test.
      const lines = content.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes(ENTRY) || lines.includes(".muonroi-cli")) return;
    }
    const comment = "# muonroi-cli local state (may contain API keys) — auto-added";
    let block: string;
    if (content.length === 0) {
      // Fresh file — no leading blank line.
      block = `${comment}\n${ENTRY}\n`;
    } else {
      const sep = content.endsWith("\n") ? "\n" : "\n\n";
      block = `${sep}${comment}\n${ENTRY}\n`;
    }
    fs.appendFileSync(gitignorePath, block);
  } catch (err) {
    // best-effort: permission denied / read-only fs — never break the caller.
    // Log at debug level only (No Silent Catch Rule) so a failure is diagnosable
    // without spamming normal runs.
    if (process.env.MUONROI_DEBUG) {
      console.error(
        `[settings] ensureFootprintGitignored failed for ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export function loadUserSettings(): UserSettings {
  return readJson<UserSettings>(getUserSettingsPath()) || {};
}

/**
 * `normalizeModelId` resolves a custom id only once its row is in the catalog. A `<name>/<model>` whose
 * `<name>` is in the customProviders being written is kept verbatim, whatever the catalog holds now.
 */
function normalizeDefaultModel(id: string, customProviders: UserSettings["customProviders"]): string {
  const slash = id.indexOf("/");
  if (slash > 0 && customProviders && Object.hasOwn(customProviders, id.slice(0, slash))) return id;
  return normalizeModelId(id);
}

export function saveUserSettings(partial: Partial<UserSettings>): void {
  const current = readJsonForSave<UserSettings>(getUserSettingsPath()) || {};
  const next: UserSettings = {
    ...current,
    ...partial,
    ...(partial.apiKey !== undefined ? { apiKey: partial.apiKey } : {}),
    ...(partial.defaultModel !== undefined
      ? {
          defaultModel: normalizeDefaultModel(partial.defaultModel, partial.customProviders ?? current.customProviders),
        }
      : {}),
    ...(partial.reasoningEffortByModel !== undefined
      ? {
          reasoningEffortByModel: Object.fromEntries(
            Object.entries(partial.reasoningEffortByModel).map(([modelId, effort]) => [
              normalizeModelId(modelId),
              effort,
            ]),
          ),
        }
      : {}),
    ...(partial.telegram !== undefined
      ? {
          telegram: {
            ...current.telegram,
            ...partial.telegram,
            audioInput: {
              ...current.telegram?.audioInput,
              ...partial.telegram?.audioInput,
            },
            sessionsByUserId: {
              ...current.telegram?.sessionsByUserId,
              ...partial.telegram?.sessionsByUserId,
            },
          },
        }
      : {}),
    ...(partial.mcp !== undefined
      ? {
          mcp: {
            ...current.mcp,
            ...partial.mcp,
            servers: partial.mcp.servers ?? current.mcp?.servers ?? [],
          },
        }
      : {}),
    ...(partial.subAgents !== undefined
      ? {
          subAgents: partial.subAgents.map((agent) => ({
            ...agent,
            model: normalizeModelId(agent.model),
          })),
        }
      : {}),
    ...(partial.shell !== undefined ? { shell: normalizeShellSettings({ ...current.shell, ...partial.shell }) } : {}),
    ...(partial.lsp !== undefined
      ? {
          lsp: mergeLspSettings(current.lsp, partial.lsp),
        }
      : {}),
  };

  writeJson(getUserSettingsPath(), next);
}

export function loadProjectSettings(cwd = process.cwd()): ProjectSettings {
  const projectPath = path.join(cwd, ".muonroi-cli", "settings.json");
  return readJson<ProjectSettings>(projectPath) || {};
}

export function saveProjectSettings(partial: Partial<ProjectSettings>, cwd = process.cwd()): void {
  const projectPath = path.join(cwd, ".muonroi-cli", "settings.json");
  // Protect the footprint BEFORE the first write so the secrets-bearing file is
  // gitignored from the moment it exists.
  ensureFootprintGitignored(cwd);
  const current = readJsonForSave<ProjectSettings>(projectPath) || {};
  writeJson(projectPath, {
    ...current,
    ...partial,
    ...(partial.model !== undefined ? { model: normalizeModelId(partial.model) } : {}),
    ...(partial.shell !== undefined ? { shell: normalizeShellSettings({ ...current.shell, ...partial.shell }) } : {}),
    ...(partial.lsp !== undefined
      ? {
          lsp: mergeLspSettings(current.lsp, partial.lsp),
        }
      : {}),
  });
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

function normalizeLspBuiltInServerSettings(raw: unknown): LspBuiltInServerSettings | undefined {
  if (!isNonNullObject(raw)) return undefined;
  const result: LspBuiltInServerSettings = {};

  if (typeof raw.enabled === "boolean") result.enabled = raw.enabled;
  if (typeof raw.command === "string" && raw.command.trim()) result.command = raw.command.trim();
  if (Array.isArray(raw.args)) {
    const args = raw.args.filter((value): value is string => typeof value === "string");
    if (args.length > 0) result.args = args;
  }
  if (isNonNullObject(raw.env)) {
    const envEntries = Object.entries(raw.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    const env = Object.fromEntries(envEntries);
    if (Object.keys(env).length > 0) result.env = env;
  }
  if (isNonNullObject(raw.initialization)) {
    result.initialization = raw.initialization;
  }
  if (Array.isArray(raw.rootMarkers)) {
    const rootMarkers = raw.rootMarkers.filter(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
    if (rootMarkers.length > 0) result.rootMarkers = rootMarkers;
  }
  if (Array.isArray(raw.extensions)) {
    const extensions = raw.extensions.filter(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
    if (extensions.length > 0) result.extensions = extensions;
  }

  return result;
}

function normalizeLspCustomServerConfig(raw: unknown): LspCustomServerConfig | null {
  if (!isNonNullObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const extensions = Array.isArray(raw.extensions)
    ? raw.extensions.filter((value): value is string => typeof value === "string" && value.trim() !== "")
    : [];
  if (!id || !command || extensions.length === 0) return null;

  const result: LspCustomServerConfig = {
    id,
    command,
    extensions,
  };

  if (typeof raw.enabled === "boolean") result.enabled = raw.enabled;
  if (Array.isArray(raw.args)) {
    result.args = raw.args.filter((value): value is string => typeof value === "string");
  }
  if (isNonNullObject(raw.env)) {
    result.env = Object.fromEntries(
      Object.entries(raw.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  }
  if (isNonNullObject(raw.initialization)) {
    result.initialization = raw.initialization;
  }
  if (Array.isArray(raw.rootMarkers)) {
    result.rootMarkers = raw.rootMarkers.filter(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
  }
  if (isNonNullObject(raw.languageIds)) {
    result.languageIds = Object.fromEntries(
      Object.entries(raw.languageIds)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].trim() !== "")
        .map(([key, value]) => [key.trim(), value]),
    );
  }

  return result;
}

export function normalizeLspSettings(raw: unknown): NormalizedLspSettings {
  if (!isNonNullObject(raw)) return { ...DEFAULT_LSP_SETTINGS };

  const builtins: Partial<Record<LspBuiltInServerId, LspBuiltInServerSettings>> = {};
  if (isNonNullObject(raw.builtins)) {
    for (const [key, value] of Object.entries(raw.builtins)) {
      const normalized = normalizeLspBuiltInServerSettings(value);
      if (!normalized) continue;
      builtins[key as LspBuiltInServerId] = normalized;
    }
  }

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_LSP_SETTINGS.enabled,
    tool: typeof raw.tool === "boolean" ? raw.tool : DEFAULT_LSP_SETTINGS.tool,
    autoInstall: typeof raw.autoInstall === "boolean" ? raw.autoInstall : DEFAULT_LSP_SETTINGS.autoInstall,
    startupTimeoutMs:
      typeof raw.startupTimeoutMs === "number" && raw.startupTimeoutMs > 0
        ? raw.startupTimeoutMs
        : DEFAULT_LSP_SETTINGS.startupTimeoutMs,
    requestTimeoutMs:
      typeof raw.requestTimeoutMs === "number" && raw.requestTimeoutMs > 0
        ? raw.requestTimeoutMs
        : DEFAULT_LSP_SETTINGS.requestTimeoutMs,
    diagnosticsDebounceMs:
      typeof raw.diagnosticsDebounceMs === "number" && raw.diagnosticsDebounceMs >= 0
        ? raw.diagnosticsDebounceMs
        : DEFAULT_LSP_SETTINGS.diagnosticsDebounceMs,
    builtins,
    servers: Array.isArray(raw.servers)
      ? raw.servers
          .map(normalizeLspCustomServerConfig)
          .filter((value): value is LspCustomServerConfig => value !== null)
      : [],
  };
}

export function mergeLspSettings(
  base: LspSettings | undefined,
  override: LspSettings | undefined,
): NormalizedLspSettings {
  const baseNormalized = normalizeLspSettings(base);
  const overrideNormalized = normalizeLspSettings(override);

  return {
    enabled: override?.enabled ?? base?.enabled ?? DEFAULT_LSP_SETTINGS.enabled,
    tool: override?.tool ?? base?.tool ?? DEFAULT_LSP_SETTINGS.tool,
    autoInstall: override?.autoInstall ?? base?.autoInstall ?? DEFAULT_LSP_SETTINGS.autoInstall,
    startupTimeoutMs: override?.startupTimeoutMs ?? base?.startupTimeoutMs ?? DEFAULT_LSP_SETTINGS.startupTimeoutMs,
    requestTimeoutMs: override?.requestTimeoutMs ?? base?.requestTimeoutMs ?? DEFAULT_LSP_SETTINGS.requestTimeoutMs,
    diagnosticsDebounceMs:
      override?.diagnosticsDebounceMs ?? base?.diagnosticsDebounceMs ?? DEFAULT_LSP_SETTINGS.diagnosticsDebounceMs,
    builtins: {
      ...baseNormalized.builtins,
      ...overrideNormalized.builtins,
    },
    servers:
      override?.servers !== undefined
        ? overrideNormalized.servers
        : base?.servers !== undefined
          ? baseNormalized.servers
          : DEFAULT_LSP_SETTINGS.servers,
  };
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
