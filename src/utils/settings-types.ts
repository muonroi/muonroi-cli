/**
 * Shapes of the two settings files: `~/.muonroi-cli/user-settings.json` (`UserSettings`) and
 * `<cwd>/.muonroi-cli/settings.json` (`ProjectSettings`), plus the small unions they use.
 * Types only: reading, writing and interpreting the values live in the other settings-* modules.
 */
import type { HooksConfig } from "../hooks/types";
import type { LspSettings } from "../lsp/types";
import type { ProviderId } from "../providers/types.js";
import type { AgentMode, ReasoningEffort } from "../types/index";
import type { ShellSettings } from "./shell";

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

export type TelegramStreamingMode = "off" | "partial";
export type CouncilExperienceMode = "off" | "advisory" | "enforcing";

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
