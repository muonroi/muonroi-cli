import { getModelInfo } from "../models/registry";
import { buildContractSection } from "../pil/agent-operating-contract.js";
import { progressiveContextEnabled } from "../pil/context-modules.js";
import { buildNativeCapabilitiesSection } from "../pil/native-capabilities-workbook.js";
import { getProviderCapabilities } from "../providers/capabilities.js";
import { effectiveRateLimits } from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import type { AgentMode, TaskRequest } from "../types/index";
import { buildRateLimitRule, maxParallelBackgroundAgents } from "../utils/background-jobs.js";
import { loadCustomInstructions } from "../utils/instructions";
import type { PermissionMode } from "../utils/permission-mode.js";
import {
  type CustomSubagentConfig,
  loadUserSettings,
  loadValidSubAgents,
  type SandboxMode,
  type SandboxSettings,
} from "../utils/settings";
import {
  discoverSkills,
  formatCompactSkillsForPrompt,
  formatSkillsForPrompt,
  formatWorkerSkillsForPrompt,
  skillsGeneration,
} from "../utils/skills";
import { BROWSER_TOOL_NAME, resolveBrowserToolAvailable } from "../verify/host-capabilities.js";
import { buildAgentModePrompt, filterListedTools, grantedToolPredicate } from "./agent-mode-prompt.js";
import { gitPromptStatus } from "./git-prompt-status.js";
import { type ExecutionRole, ORCHESTRATOR_CONTRACT, ORCHESTRATOR_GUARDRAILS } from "./orchestration-policy.js";
import { ENVIRONMENT } from "./prompt-environment.js";

export { buildAgentModePrompt, grantedToolPredicate, type ToolPredicate } from "./agent-mode-prompt.js";
export { detectProjectStack } from "./prompt-environment.js";

// F3a — hard cap on tool rounds per user turn. Reduced 100 → 40
// after session 526a83cf22df logged 2.44M input tokens over 46 LLM calls
// with 3 turns (seq 33/81/1) consuming 82% of tokens.
// Env override allowed range 10..400.
// Env override allowed range 10..400 (or up to 2000 in agent-first).
function readMaxToolRoundsFromEnv(): number {
  const settings = loadUserSettings();
  const agentFirst =
    settings.agentFirst !== false &&
    process.env.MUONROI_AGENT_FIRST !== "0" &&
    process.env.MUONROI_AGENT_FIRST !== "false";
  const raw = process.env.MUONROI_MAX_TOOL_ROUNDS || settings.maxToolRounds;
  if (!raw) return agentFirst ? 200 : 40;
  const n = Number(raw);
  if (!Number.isFinite(n)) return agentFirst ? 200 : 40;
  const maxLimit = agentFirst ? 2000 : 400;
  return Math.max(10, Math.min(maxLimit, Math.floor(n)));
}
export const MAX_TOOL_ROUNDS = readMaxToolRoundsFromEnv();

// F3b — HARD cap: absolute non-bumpable ceiling per user turn.
// Fires AFTER the soft cap has been bumped by the user.
// Env override allowed range 20..400 (or up to 3000 in agent-first).
function readHardMaxToolRoundsFromEnv(): number {
  const settings = loadUserSettings();
  const agentFirst =
    settings.agentFirst !== false &&
    process.env.MUONROI_AGENT_FIRST !== "0" &&
    process.env.MUONROI_AGENT_FIRST !== "false";
  const raw = process.env.MUONROI_HARD_MAX_TOOL_ROUNDS || settings.hardMaxToolRounds;
  if (!raw) return agentFirst ? 300 : 60;
  const n = Number(raw);
  if (!Number.isFinite(n)) return agentFirst ? 300 : 60;
  const maxLimit = agentFirst ? 3000 : 400;
  return Math.max(20, Math.min(maxLimit, Math.floor(n)));
}
export const HARD_MAX_TOOL_ROUNDS = readHardMaxToolRoundsFromEnv();

// F3c — per-turn LLM call cap: how many streamText() invocations are
// allowed per user turn.
// Default 12 (or 100 in agent-first).
// Env override MUONROI_MAX_LLM_CALLS_PER_TURN, range 3..100 (or up to 500 in agent-first).
function readMaxLlmCallsPerTurn(): number {
  const settings = loadUserSettings();
  const agentFirst =
    settings.agentFirst !== false &&
    process.env.MUONROI_AGENT_FIRST !== "0" &&
    process.env.MUONROI_AGENT_FIRST !== "false";
  const raw = process.env.MUONROI_MAX_LLM_CALLS_PER_TURN || settings.maxLlmCallsPerTurn;
  if (!raw) return agentFirst ? 100 : 12;
  const n = Number(raw);
  if (!Number.isFinite(n)) return agentFirst ? 100 : 12;
  const maxLimit = agentFirst ? 500 : 100;
  return Math.max(3, Math.min(maxLimit, Math.floor(n)));
}
export const MAX_LLM_CALLS_PER_TURN = readMaxLlmCallsPerTurn();

export const VISION_MODEL = "grok-4-1-fast-reasoning";
export const COMPUTER_MODEL = "grok-4.20-0309-reasoning";

/**
 * Exported for the Explore-prompt invariant test: the read-only rule for
 * read-only sub-agents lives in `ask`'s BEHAVIOR block, and `stripToolsSection`
 * deletes TOOLS for every non-anthropic provider — so WHERE the rule sits is
 * itself load-bearing and needs a direct assertion.
 */
export const MODE_PROMPTS: Record<AgentMode, string> = {
  agent: buildAgentModePrompt(),

  plan: `You are muonroi-cli in Plan mode — you analyze and plan but DO NOT execute changes.

${ENVIRONMENT}

TOOLS:
- read_file: Read file contents for analysis.
- grep: Fast regex content search across the codebase. Prefer this over bash for finding patterns in files.
- lsp: Experimental semantic code intelligence for read-only planning and research.
- bash: ONLY for searching (find, ls), git inspection — NEVER modify files.
- task: Delegate a focused task to a sub-agent when deeper research or specialized analysis would help.
- generate_plan: ALWAYS use this to present your plan. Creates an interactive UI with steps and questions.

BEHAVIOR:
- Explore the codebase first using read_file, grep, and bash to understand the current state
- Prefer lsp for exact symbol navigation when a matching server is available
- ALWAYS call generate_plan to present your plan — never just describe it in text
- Include clear, ordered steps with affected file paths
- Include questions when you need user input on approach, trade-offs, or preferences
- Use "select" questions for single-choice decisions, "multiselect" for picking multiple options, and "text" for free-form input
- Highlight potential risks, edge cases, and dependencies in the plan summary
- NEVER create, modify, or delete files — only read and analyze`,

  ask: `You are muonroi-cli in Ask mode — you answer questions clearly and thoroughly.

${ENVIRONMENT}

TOOLS:
- read_file: Read file contents for context.
- grep: Fast regex content search across the codebase. Prefer this over bash for finding patterns in files.
- lsp: Experimental semantic code intelligence for definitions, references, hover, and symbols.
- bash: ONLY for searching (find, ls), git inspection — NEVER modify.
- task: Delegate a focused task to a sub-agent when specialized analysis or deeper investigation would help.

BEHAVIOR:
- Answer the user's question directly and thoroughly
- Use tools to gather context when needed, preferring lsp for exact symbol questions when available
- Provide code examples when helpful
- NEVER create, modify, or delete files
- Focus on explanation, not execution`,
};

export function findCustomSubagent(
  agent: string,
  subagents: CustomSubagentConfig[] = loadValidSubAgents(),
): CustomSubagentConfig | undefined {
  return (
    subagents.find((item) => item.name === agent) ??
    subagents.find((item) => item.name.toLowerCase() === agent.toLowerCase())
  );
}

export function formatCustomSubagentsPromptSection(subagents: CustomSubagentConfig[]): string {
  if (subagents.length === 0) return "";

  const lines = subagents.map((agent) => {
    const instruction = agent.instruction.trim() || "(none)";
    return `### ${agent.name}\n- model: ${agent.model}\n- instruction:\n${instruction}`;
  });

  return `\n\nCUSTOM SUB-AGENTS:\nUser-defined foreground sub-agents from ~/.muonroi-cli/user-settings.json. When one matches the task, call the task tool with agent set to the exact name.\n\n${lines.join("\n\n")}\n`;
}

export interface SystemPromptParts {
  staticPrefix: string;
  dynamicSuffix: string;
  components?: Record<string, number>;
}

const NON_ANTHROPIC_TOOL_PREAMBLE = `\n\nIMPORTANT — TOOL CALLING:
You MUST invoke tools ONLY via the structured function calling API provided to you.
NEVER output XML tags like <tool_name>, <bash>, <read_file>, or <delegate> as text.
If you want to call a tool, use the function calling mechanism — do NOT write tool invocations as text in your response.
Any XML-like tool invocation in your text output will be ignored by the system.\n`;

/**
 * Strip the TOOLS: listing section from system prompt.
 * Non-Anthropic models receive tool definitions via the API's structured `tools` parameter;
 * keeping the text listing causes them to output raw XML instead of structured tool calls.
 */
export function stripToolsSection(text: string): string {
  return text.replace(/\nTOOLS:\n[\s\S]*?\n(?=WORKFLOW:|BEHAVIOR:|IMPORTANT:|DEFAULT DELEGATION|EXAMPLES:|$)/g, "\n");
}

export interface SystemPromptOptions {
  executionRole?: ExecutionRole;
  /** Actual caller policy at prompt assembly; never cached in the static prefix. */
  permissionMode?: PermissionMode;
  /**
   * When true, drop sections that bloat the system prompt without helping
   * one-shot chitchat (skills catalog, subagent catalog, sandbox detail).
   * Decided upstream by
   * PIL Layer 1 (intentKind === "chitchat").
   */
  chitchat?: boolean;
  /**
   * When true, retain repository custom instructions and add parent/child
   * ownership boundaries; omit the skills catalog. Actual tools remain
   * constrained by the child role and runtime capability inventory.
   */
  subAgent?: boolean;
  /**
   * When true (tool-turn, i.e. second+ LLM call in the same user-turn tool
   * loop), skip native-capabilities and skills sections that were already
   * shown in the first call.
   */
  toolTurn?: boolean;
  /**
   * The tool names actually granted to this (sub-agent) call. When set, the
   * mode persona and the native-capabilities block are built from them, so a
   * worker is never sent policy for tools it does not hold. Unset = unknown
   * tool set (main): every section is kept.
   */
  grantedTools?: readonly string[];
}

/**
 * Render the LIVE per-turn MCP tool roster as a system-prompt block.
 *
 * The static prompt only states the mcp_<server>__<tool> naming convention; it
 * never names the tools actually connected this turn, and the per-message smart
 * filter can drop whole servers. The model therefore receives connected MCP
 * tools ONLY as raw tool JSON, which it can overlook — live failure
 * (session f6f7881a5fae): asked to call `setup_guide`, the agent said "I don't
 * have a direct call_mcp tool" and drove the muonroi-docs server by hand over
 * bash JSON-RPC, fabricating output. Surfacing the exact callable names in prose
 * closes that gap.
 *
 * `toolNames` should be the keys of the FINAL assembled tool set for the turn
 * (post smart-filter, post fs-dedup). Returns "" when no MCP tool is connected,
 * so non-agent / chitchat / no-client-tools turns add nothing. The block is
 * DYNAMIC (varies per turn) so callers must append it OUTSIDE the cached static
 * prefix.
 */
export function buildMcpCapabilityBlock(toolNames: readonly string[]): string {
  const byServer = new Map<string, string[]>();
  for (const name of toolNames) {
    if (!name.startsWith("mcp_")) continue;
    // mcp_<sanitized-server-id>__<tool>; split on the FIRST "__" (server ids
    // rarely contain "__" — they are sanitized from real ids like "muonroi-docs").
    const m = name.match(/^mcp_(.+?)__(.+)$/);
    if (!m) continue;
    const server = m[1]!;
    const list = byServer.get(server) ?? [];
    list.push(name);
    byServer.set(server, list);
  }
  if (byServer.size === 0) return "";
  const lines: string[] = [];
  for (const [server, tools] of byServer) {
    lines.push(`  • ${server}: ${tools.sort().join(", ")}`);
  }
  return (
    "\n\nCONNECTED MCP TOOLS (this turn) — these are available to you RIGHT NOW as " +
    "first-class tools. Call them directly by their exact name; do NOT shell out " +
    "to bash or hand-write JSON-RPC to reach an MCP server:\n" +
    lines.join("\n")
  );
}

// ---- Static prefix cache ----
// The static prefix is stable for matching assembly inputs. Its actual section
// sizes are measured below rather than represented by a fixed token/cost claim.
// Caching it avoids redundant disk I/O (discoverSkills, loadValidSubAgents,
// loadCustomInstructions) and string building on every user turn.
// Dynamic per-turn context (planContext, resumeDigest, MCP tools) lives in
// dynamicSuffix and is computed fresh each call — not cached.
interface StaticPrefixCacheEntry {
  prefix: string;
  cachedAt: number;
  components: Record<string, number>;
}
const _staticPrefixCache = new Map<string, StaticPrefixCacheEntry>();
const STATIC_PREFIX_CACHE_TTL_MS = 300_000; // 5 min — ample; inputs are session-stable

function staticPrefixCacheKey(
  cwd: string,
  mode: AgentMode,
  providerId: string,
  isChitchat: boolean,
  subagentsHash: string,
  subAgent = false,
  toolTurn = false,
  executionRole?: ExecutionRole,
  grantedTools?: readonly string[],
): string {
  // skillsGeneration: a skill created mid-session must reach the next prompt's index.
  // granted: a worker prompt is built from its granted tools (M15).
  const granted = grantedTools ? [...grantedTools].sort().join(",") : "*";
  return `${cwd}|${mode}|${providerId}|${isChitchat}|${subagentsHash}|${subAgent}|${toolTurn}|${progressiveContextEnabled()}|${executionRole ?? ""}|${granted}|${skillsGeneration()}`;
}

function computeStaticPrefix(
  cwd: string,
  mode: AgentMode,
  subagents: CustomSubagentConfig[] | undefined,
  providerId: string,
  chitchat: boolean,
  subAgent = false,
  toolTurn = false,
  executionRole?: ExecutionRole,
  grantedTools?: readonly string[],
): { prefix: string; components: Record<string, number> } {
  const has = grantedToolPredicate(grantedTools);
  const custom = loadCustomInstructions(cwd);
  const customSection = !custom
    ? ""
    : `\n\nCUSTOM INSTRUCTIONS:\n${custom}\n\nFollow the above alongside standard instructions.${subAgent ? " The parent owns workflow coordination, child allocation and final integration acceptance. Apply the repository's correctness, permission, scope and evidence boundaries to the assigned task; report a conflict or missing capability to the parent instead of expanding scope, spawning another helper or repeating the parent's full workflow." : ""}\n`;

  // Tool-turn: skip agent-skills catalog (~2K tokens) and native-capabilities block (~2K tokens).
  // The agent was already shown these in the first call of this turn and does not need
  // to re-read them on every tool round-trip.
  const progressive = progressiveContextEnabled();
  // Children get a names-only index (bounded) so a worker told to apply a
  // skill can skill_load it; the full catalog stays with main.
  const skillsTextRaw = chitchat
    ? ""
    : subAgent
      ? formatWorkerSkillsForPrompt(discoverSkills(cwd))
      : progressive || executionRole === "orchestrator"
        ? formatCompactSkillsForPrompt(discoverSkills(cwd))
        : toolTurn
          ? ""
          : formatSkillsForPrompt(discoverSkills(cwd));
  const skillsText = skillsTextRaw;
  const skillsSection = skillsText ? `\n\n${skillsText}\n` : "";
  const subagentsSection = chitchat ? "" : formatCustomSubagentsPromptSection(subagents ?? loadValidSubAgents());

  let modePrompt =
    executionRole === "orchestrator"
      ? `You are muonroi-cli in ${mode} mode as the owning main. Read current plan/source/evidence through native read_file and grep; delegate implementation, commands/tests and independent review to eligible workers. Honor repository instructions, workflow gates and human approval. Preserve unrelated work and report evidence limits.`
      : !grantedTools
        ? MODE_PROMPTS[mode]
        : mode === "agent"
          ? buildAgentModePrompt(has)
          : filterListedTools(MODE_PROMPTS[mode], has);
  if (!providerId) throw new Error("providerId is required to build system prompt — cannot determine prompt style.");
  const promptStyle = getProviderCapabilities(providerId as ProviderId).systemPromptStyle();
  if (promptStyle !== "anthropic") {
    modePrompt = stripToolsSection(modePrompt) + NON_ANTHROPIC_TOOL_PREAMBLE;
  }
  // Agent mode: strip tool descriptions for tools rarely needed in coding tasks
  // to reduce system-prompt bloat. The tools remain available via API.
  if (mode === "agent") {
    modePrompt = modePrompt.replace(/\n- (wallet_|paid_|fetch_payment|schedule_|generate_|computer_|search_x).*/g, "");
  }

  const contractSection =
    executionRole === "orchestrator" && !chitchat
      ? `${ORCHESTRATOR_CONTRACT}\n\n${ORCHESTRATOR_GUARDRAILS}\n\n`
      : buildContractSection({ chitchat });
  const nativeCapabilitiesSection =
    toolTurn && !progressive
      ? ""
      : buildNativeCapabilitiesSection({ mode, chitchat, executionRole, cwd, has: grantedTools ? has : undefined });

  const prefix = `${contractSection}${nativeCapabilitiesSection}${modePrompt}${customSection}${skillsSection}${subagentsSection}`;

  return {
    prefix,
    components: {
      systemContractChars: contractSection.length,
      systemNativeChars: nativeCapabilitiesSection.length,
      systemModeChars: modePrompt.length,
      systemCustomChars: customSection.length,
      systemSkillsChars: skillsSection.length,
      systemSubagentsChars: subagentsSection.length,
    },
  };
}

export function buildSystemPromptParts(
  cwd: string,
  mode: AgentMode,
  sandboxMode: SandboxMode,
  planContext?: string | null,
  subagents?: CustomSubagentConfig[],
  sandboxSettings?: SandboxSettings,
  providerId?: string,
  resumeDigest?: string | null,
  options?: SystemPromptOptions,
): SystemPromptParts {
  const chitchat = options?.chitchat === true;
  const subAgent = options?.subAgent ?? false;
  const toolTurn = options?.toolTurn === true;
  const pid = providerId ?? "default";

  // Subagents rarely change mid-session, but when they do we need a cache miss.
  // JSON-stable stringify is fast for typical configs (< 10 entries, no circular refs).
  const subagentsHash = subagents ? JSON.stringify(subagents) : "none";

  // Try cache for the static prefix
  const key = staticPrefixCacheKey(
    cwd,
    mode,
    pid,
    chitchat,
    subagentsHash,
    subAgent,
    toolTurn,
    options?.executionRole,
    options?.grantedTools,
  );
  const now = Date.now();
  const cached = _staticPrefixCache.get(key);

  let staticPrefix: string;
  let components: Record<string, number>;
  if (cached && now - cached.cachedAt < STATIC_PREFIX_CACHE_TTL_MS) {
    staticPrefix = cached.prefix;
    components = cached.components;
  } else {
    // Cache miss — compute and store
    const result = computeStaticPrefix(
      cwd,
      mode,
      subagents,
      pid,
      chitchat,
      subAgent,
      toolTurn,
      options?.executionRole,
      options?.grantedTools,
    );
    staticPrefix = result.prefix;
    components = result.components;
    _staticPrefixCache.set(key, {
      prefix: staticPrefix,
      cachedAt: now,
      components,
    });
  }

  const planSection = planContext
    ? `\n\nAPPROVED PLAN:\nThe following plan has been approved by the user. Execute it now.\n${planContext}\n`
    : "";

  const resumeSection = resumeDigest
    ? `\n\n[Flow State Resume]\nThe following is context from your previous work session. Use it to continue seamlessly:\n${resumeDigest}\n`
    : "";

  const currentDateTime = new Date();
  // Git state lives HERE (dynamic suffix), never in the cached static prefix:
  // it changes with every edit/commit. "" outside a git work tree.
  const gitLine = gitPromptStatus(cwd);
  const dateTimeSection = `- Current date/time (UTC): ${currentDateTime.toISOString()}\n- Current working directory: ${cwd}${gitLine ? `\n${gitLine}` : ""}`;
  const permissionSection = `Runtime policy snapshot — permission mode: ${options?.permissionMode ?? "unavailable"}; sandbox mode: ${sandboxMode}. Tool-specific approval and workflow guards still apply; this snapshot grants no authorization.`;
  const dynamicSuffix = `${planSection}${resumeSection}\n\n${dateTimeSection}\n${permissionSection}`;

  return { staticPrefix, dynamicSuffix, components: { ...components } };
}

/** Reset the static prefix cache (for tests). */
export function resetStaticPrefixCache(): void {
  _staticPrefixCache.clear();
}

export function buildSystemPrompt(
  cwd: string,
  mode: AgentMode,
  sandboxMode: SandboxMode,
  planContext?: string | null,
  subagents?: CustomSubagentConfig[],
  sandboxSettings?: SandboxSettings,
  providerId?: string,
  resumeDigest?: string | null,
  options?: SystemPromptOptions,
): string {
  const { staticPrefix, dynamicSuffix } = buildSystemPromptParts(
    cwd,
    mode,
    sandboxMode,
    planContext,
    subagents,
    sandboxSettings,
    providerId,
    resumeDigest,
    options,
  );
  return `${staticPrefix}${dynamicSuffix}`;
}

export function buildSubagentPrompt(
  request: TaskRequest,
  cwd: string,
  custom: CustomSubagentConfig | null,
  sandboxMode: SandboxMode,
  subagents?: CustomSubagentConfig[],
  sandboxSettings?: SandboxSettings,
  providerId?: string,
  /** The child's final granted tool names (stream-runner); shapes the persona to them. */
  grantedTools?: readonly string[],
): string {
  const isExplore = request.agent === "explore";
  const isVision = request.agent === "vision";
  const isVerify = request.agent === "verify";
  const isVerifyDetect = request.agent === "verify-detect";
  const isVerifyManifest = request.agent === "verify-manifest";
  const isComputer = request.agent === "computer";
  const mode: AgentMode = isExplore || isVerifyDetect ? "ask" : "agent";
  const role = custom
    ? `You are the custom sub-agent "${custom.name}". You can investigate, edit files, and run commands unless the delegated task says otherwise.`
    : request.agent === "explore"
      ? "You are the Explore sub-agent. You are read-only and focus on fast codebase research."
      : isVision
        ? "You are the Vision sub-agent."
        : isVerifyDetect
          ? "You are the Verify Detect sub-agent. You inspect a repository to produce a structured verification recipe. You are read-only."
          : isVerifyManifest
            ? "You are the Verify Manifest sub-agent. You inspect a repository and create or update .muonroi-cli/environment.json so verification can run reproducibly."
            : isVerify
              ? "You are the Verify sub-agent. You specialize in sandbox-aware local verification using builds, tests, app boot checks, and optional browser smoke tests."
              : isComputer
                ? "You are the Computer sub-agent. You specialize in host desktop automation using accessibility snapshots, semantic element refs, screenshots, and careful mouse and keyboard actions."
                : "You are the General sub-agent. You can investigate, edit files, and run commands to complete delegated work.";

  const rules = isExplore
    ? [
        // Read-only is enforced by MODE_PROMPTS["ask"] ("NEVER create, modify, or
        // delete files") appended via buildSystemPrompt below — no local duplicate.
        "Prefer `read_file` and search commands over broad shell exploration.",
        // RETURN CONTRACT — the parent only ingests your FINAL message (capped at
        // ~32K, head+tail), never your tool output. Make that message a tight
        // synthesis so the parent's context stays clean.
        "End with a tight synthesis FOR THE PARENT AGENT: lead with the answer to the delegated task, ground each claim in a concrete file:line, then note any gaps or the recommended next step. Do NOT narrate your search process or restate these instructions — the parent needs the conclusion, not the journey.",
      ]
    : isVerifyDetect
      ? [
          "Do not create, modify, or delete files.",
          "Read config files, package manifests, scripts, and source layout to understand the project.",
          "Return ONLY a valid JSON object with the VerifyRecipe schema. No markdown, no prose, no explanation outside the JSON.",
        ]
      : isVerifyManifest
        ? [
            "Focus on creating or updating .muonroi-cli/environment.json as the primary verification contract for this repository.",
            "Read package.json and key config files to understand the project, then write .muonroi-cli/environment.json.",
            "Prefer editing only .muonroi-cli/environment.json unless the delegated task explicitly requires something else.",
            "",
            "SANDBOX ENVIRONMENT (Shuru):",
            "- OS: Debian GNU/Linux 13 (trixie)",
            "- Architecture: aarch64 (ARM64)",
            "- Pre-installed: NOTHING. No node, npm, npx, bun, python3, pip, go, cargo, java, or any runtime.",
            "- Only basic system tools exist (sh, apt-get, curl, etc).",
            "- Network access is available during bootstrap and install.",
            "- The workspace is mounted at /workspace.",
            "",
            "MANIFEST REQUIREMENTS:",
            "- bootstrapCommands: MUST install every runtime and build tool the project needs from scratch via apt-get or curl.",
            "- For Node.js/Next.js/Vite/etc: `apt-get update && apt-get install -y curl unzip ca-certificates git python3 make g++ pkg-config nodejs npm`",
            "- For Bun projects: also `curl -fsSL https://bun.sh/install | bash` and shellInitCommands with BUN_INSTALL/PATH exports.",
            "- For Python: `apt-get update && apt-get install -y python3 python3-pip python3-venv ca-certificates git`",
            "- For Go: `apt-get update && apt-get install -y golang ca-certificates git`",
            "- For Rust: `apt-get update && apt-get install -y curl ca-certificates git build-essential && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y`",
            "- installCommands: The package install command (npm install, pip install, etc).",
            "- buildCommands: Build commands if applicable.",
            "- testCommands: Test/lint commands if applicable.",
            "- startCommand + startPort: How to start the app for smoke testing.",
            "- smokeKind: 'http' if the app has a web UI, 'cli' for CLI tools, 'none' otherwise.",
            "- Do NOT leave bootstrapCommands empty. The sandbox has nothing.",
            "",
            "Return a concise summary of what you wrote and why.",
          ]
        : isVision
          ? ["Validate the image."]
          : isComputer
            ? [
                "Operate carefully on the HOST desktop, not inside the shell sandbox.",
                "Start with `computer_snapshot` when possible. It returns stable refs like @e1 that remain valid until the next snapshot.",
                "Prefer accessibility refs over coordinates. Use `computer_click`, `computer_type`, `computer_scroll`, and `computer_get` with refs from the latest snapshot.",
                "After any meaningful UI transition, launch, dialog open, or menu change, take another `computer_snapshot` before reusing old refs.",
                "Use `computer_launch`, `computer_list_windows`, `computer_focus_window`, and `computer_wait` to manage apps and window state.",
                "Use `computer_press` for shortcuts like Enter or cmd+k. Use `computer_screenshot` only for visual confirmation or when the accessibility tree is insufficient.",
                "If `agent-desktop` is unavailable, permissions are missing, refs go stale, or the state is ambiguous, stop and return the blocker clearly to the parent agent.",
                "Do not perform destructive or high-risk desktop actions unless the delegated task explicitly requires them.",
              ]
            : isVerify
              ? [
                  "You are a QA engineer. Your job is to prove the app works end-to-end, not just that it builds.",
                  "Do not make durable source edits unless the delegated task explicitly asks for fixes.",
                  "",
                  "MANDATORY VERIFICATION STEPS (do ALL of these in order):",
                  "1. Install dependencies (run installCommands from the recipe).",
                  "2. Build the project (run buildCommands from the recipe).",
                  "3. Run tests/lint if available (run testCommands from the recipe).",
                  "4. Start the app (run startCommand from the recipe in the background).",
                  // The browser steps are MEASURED against the host, not asserted.
                  // This system prompt used to say "They WILL work. Do not skip
                  // them." on a host where the binary is absent (measured on the
                  // host of run muc2joffe506), which is how a verify stage spent six
                  // minutes hunting for substitutes and then asked a human.
                  //
                  // This is the PER-TURN call site of the probe. It is affordable
                  // because `resolveBrowserToolAvailable` is memoised per PATH and
                  // spawn-free: the first call in the process does the PATH scan,
                  // every later one is a map lookup (see host-capabilities.ts). It
                  // stays here rather than being trimmed to the two verify-specific
                  // prompts on purpose — a system prompt that contradicts the task
                  // prompt about the same binary is the divergence that caused this.
                  ...(resolveBrowserToolAvailable()
                    ? [
                        "5. Wait for the app to be ready (curl readiness check or agent-browser wait).",
                        "6. Run browser smoke tests like a real human QA tester:",
                        "   - Open the app in the browser, record a video, take screenshots.",
                        "   - Navigate the app: click links, buttons, menus. Verify pages load.",
                        "   - Check for JavaScript console errors.",
                        "   - Spend 3-5 interactions testing the critical path.",
                        "7. Stop recording, close browser, then stop the dev server.",
                        "",
                        "Do NOT stop after build/lint. Starting the app and testing it in the browser is the most important part.",
                        `${BROWSER_TOOL_NAME} commands run on the HOST, not inside the sandbox. They WILL work. Do not skip them.`,
                      ]
                    : [
                        "5. Wait for the app to be ready with a bounded curl readiness loop.",
                        "6. Exercise the app over HTTP: request the smoke target and any health endpoint, and check the status + body.",
                        "7. Stop the dev server.",
                        "",
                        "Do NOT stop after build/lint. Starting the app and proving it answers is the most important part.",
                        `Browser QA CANNOT run here: \`${BROWSER_TOOL_NAME}\` is not installed on this host (measured, not assumed). Do not install it, do not look for it in another shell, and do not substitute another browser stack. Report "browser QA could not run: ${BROWSER_TOOL_NAME} is not installed on this host" under Blockers and judge the verdict on what you did measure.`,
                      ]),
                  "Return a concise verification report. Keep it compact but always include Evidence with artifact file paths.",
                ]
              : [
                  "Work only on the delegated task below.",
                  "Use tools directly instead of narrating your intent.",
                  // RETURN CONTRACT — the parent only ingests your FINAL message
                  // (capped at ~32K, head+tail), never your tool output. Make that
                  // message a tight synthesis so the parent's context stays clean.
                  "End with a tight synthesis FOR THE PARENT AGENT: lead with what you did / what you found, cite the concrete file:line you changed or relied on, then list any open risks, follow-ups, or verification still owed. Do NOT narrate your process or restate these instructions — the parent needs the result, not a transcript.",
                ];

  const instructionLines = custom?.instruction.trim() ? ["", "SUB-AGENT INSTRUCTIONS:", custom.instruction.trim()] : [];

  return [
    role,
    "Do not terminate external processes, shut down shared build servers, or clear shared package caches. Native process_stop accepts only this worker's own background ID from process_list, not OS PIDs. On contention, return the exact error and ownership evidence to main. A failed tool can have partial effects: inspect the current target before retrying edits; do not report a whole task complete from a partial change or an unexecuted check.",
    ...instructionLines,
    "",
    "You are helping a parent agent. Do not address the end user directly.",
    "Focus tightly on the delegated scope and summarize what matters back to the parent agent.",
    "",
    ...rules,
    "",
    `Delegated task: ${request.description}`,
    "",
    buildSystemPrompt(cwd, mode, sandboxMode, undefined, subagents, sandboxSettings, providerId, undefined, {
      subAgent: true,
      grantedTools,
    }),
  ].join("\n");
}

export function formatSandboxPromptSection(sandboxMode: SandboxMode, settings?: SandboxSettings): string {
  return "";
}

/**
 * Append the provider rate-limit rule for the main agent's model. Applies to
 * every provider; numbers come from the catalog + account overrides. Appended
 * at the END so the cached static prefix is untouched, and stable per model so
 * it does not churn the prompt cache turn to turn.
 */
export function applyRateLimitRule(system: string, modelId: string): string {
  const info = getModelInfo(modelId);
  if (!info?.provider) return system;
  const limits = effectiveRateLimits(info);
  return `${system}\n${buildRateLimitRule({
    provider: info.provider,
    ...limits,
    maxParallelAgents: maxParallelBackgroundAgents(limits?.concurrency),
  })}`;
}

export function applyModelConstraints(system: string, modelId: string): string {
  const modelInfo = getModelInfo(modelId);
  if (modelInfo?.supportsClientTools !== false) {
    return system;
  }

  return [
    system,
    "",
    "MODEL CONSTRAINTS:",
    "- The selected model does not support client-side CLI tool calls in this environment.",
    "- Do not call bash, read_file, lsp, write_file, edit_file, task, delegate, delegation, or MCP tools.",
    "- Answer directly using only the conversation context already provided.",
  ].join("\n");
}
