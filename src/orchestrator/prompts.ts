import * as fs from "node:fs";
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
import { logger } from "../utils/logger.js";
import type { PermissionMode } from "../utils/permission-mode.js";
import {
  type CustomSubagentConfig,
  loadUserSettings,
  loadValidSubAgents,
  type SandboxMode,
  type SandboxSettings,
} from "../utils/settings";
import { resolveShell } from "../utils/shell.js";
import {
  discoverSkills,
  formatCompactSkillsForPrompt,
  formatSkillsForPrompt,
  formatWorkerSkillsForPrompt,
  skillsGeneration,
} from "../utils/skills";
import { BROWSER_TOOL_NAME, resolveBrowserToolAvailable } from "../verify/host-capabilities.js";
import { gitPromptStatus } from "./git-prompt-status.js";
import { type ExecutionRole, ORCHESTRATOR_CONTRACT, ORCHESTRATOR_GUARDRAILS } from "./orchestration-policy.js";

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
 * Phase 5 Fix — Env-aware ENVIRONMENT block.
 *
 * Replaces the static rendering-only block with a dynamic block that
 * tells the model exactly which OS + shell + cwd it's operating in.
 * Without this the model historically emitted PowerShell cmdlets
 * (Get-ChildItem, Select-Object, $null), cmd.exe syntax (del, if exist),
 * or POSIX tools that aren't installed (hyperfine) — all of which fail
 * silently in the bash tool and waste tokens on retry-cascades.
 *
 * Evidence: sessions f9a4cea1bf44, 9c63a38197f3, d0dc4a1f542a,
 * 77cd2e11c6a5, 1bc27b79223c all logged shell-mismatch errors.
 *
 * The block is recomputed on each system-prompt assembly so settings
 * changes (MUONROI_SHELL override, shell.kind config) are reflected
 * without a CLI restart.
 */
/**
 * Deterministically detect the project's stack from manifest/lockfile presence
 * at the workspace root. Pure (no LLM), cheap (one readdir), zero-hardcode (no
 * model/provider IDs — only ecosystem markers). Returns a compact one-line
 * summary like "TypeScript · pkg: bun · tests: vitest · vcs: git", or "" when
 * nothing recognizable is present (greenfield / unreadable dir).
 *
 * Motivation (2026-06-14 dogfood): the ENVIRONMENT block told the model its OS,
 * shell, and cwd but never WHICH project it was in — so the model acted
 * context-blind, assumed Python, and asked the user to describe the repo it was
 * already running inside. This gives every model, on every turn, in every mode
 * (agent/plan/ask) and for every provider (it is NOT in the strippable TOOLS
 * section), a concrete self-model of the codebase it can act on.
 */
export function detectProjectStack(cwd: string): string {
  let entries: string[];
  try {
    entries = fs.readdirSync(cwd);
  } catch (err) {
    // Best-effort enrichment: a missing/unreadable cwd simply omits the stack
    // line (the ENVIRONMENT cwd line already surfaces "<unknown>"). Debug-gated
    // so prompt assembly never corrupts the TUI at startup.
    logger.error("orchestrator", `detectProjectStack failed for ${cwd}`, { error: err });
    return "";
  }

  const has = (name: string): boolean => entries.includes(name);
  const hasExt = (ext: string): boolean => entries.some((e) => e.toLowerCase().endsWith(ext));

  let lang = "";
  if (has("tsconfig.json")) lang = "TypeScript";
  else if (has("package.json")) lang = "JavaScript/Node";
  else if (has("Cargo.toml")) lang = "Rust";
  else if (has("go.mod")) lang = "Go";
  else if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) lang = "Python";
  else if (hasExt(".csproj") || hasExt(".sln") || has("Directory.Build.props")) lang = ".NET/C#";
  else if (has("pom.xml")) lang = "Java (Maven)";
  else if (has("build.gradle") || has("build.gradle.kts")) lang = "Java/Kotlin (Gradle)";

  let pkg = "";
  if (has("bun.lockb") || has("bun.lock")) pkg = "bun";
  else if (has("pnpm-lock.yaml")) pkg = "pnpm";
  else if (has("yarn.lock")) pkg = "yarn";
  else if (has("package-lock.json")) pkg = "npm";

  let tests = "";
  if (entries.some((e) => /^vitest\.([\w.-]+\.)?config\.(ts|js|mjs|cjs|cts|mts)$/i.test(e))) tests = "vitest";
  else if (entries.some((e) => /^jest\.config\./i.test(e))) tests = "jest";
  else if (has("pytest.ini") || has("tox.ini")) tests = "pytest";

  const vcs = has(".git") ? "git" : "";

  const segs: string[] = [];
  if (lang) segs.push(lang);
  if (pkg) segs.push(`pkg: ${pkg}`);
  if (tests) segs.push(`tests: ${tests}`);
  if (vcs) segs.push(`vcs: ${vcs}`);
  return segs.join(" · ");
}

function buildEnvironmentBlock(includeShellRules = true): string {
  const platform = process.platform;
  const osName =
    platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform;
  const shell = resolveShell({});
  const shellKindLabel =
    shell.kind === "bash"
      ? "POSIX bash"
      : shell.kind === "wsl"
        ? "WSL bash (POSIX)"
        : shell.kind === "powershell"
          ? "PowerShell"
          : shell.kind === "cmd"
            ? "cmd.exe"
            : shell.kind;
  const cwd = (() => {
    try {
      return process.cwd();
    } catch {
      return "<unknown>";
    }
  })();

  // Shell-specific forbidden-pattern guidance. Each rule is tied to an
  // observed failure pattern in production telemetry.
  const shellRules: string[] = [];
  if (shell.kind === "bash" || shell.kind === "wsl") {
    shellRules.push(
      "- The bash tool runs POSIX shell. ONLY use POSIX commands: ls, grep, sed, awk, wc, find, cat, cut, sort, uniq, head, tail, xargs.",
      "- DO NOT use PowerShell cmdlets: Get-ChildItem, Select-Object, Where-Object, Measure-Object, Write-Host, $null, ConvertTo-Json, etc.",
      "- DO NOT use cmd.exe syntax: dir, del, copy, move, rd, md, if exist, for %%, type, &, |, > nul.",
      "- For paths in commands, use forward slashes (e.g. src/foo.ts) or escape backslashes. Paths like /d/Personal/... auto-translate to D:\\Personal\\....",
    );
    if (platform === "win32") {
      shellRules.push(
        '- When a Windows-native command is genuinely needed, invoke it explicitly: `cmd.exe /c "command"` or `powershell -NoProfile -Command "command"`.',
      );
    }
    shellRules.push(
      "- CRITICAL: Batch independent commands in ONE call with `&&` or `;` instead of N sequential calls — each extra call adds ~500 tokens of overhead and prevents cross-request cache reuse. Examples: `ls && cat file` or `a; b; c; d` instead of four separate bash calls.",
    );
  } else if (shell.kind === "powershell") {
    shellRules.push(
      "- The bash tool runs PowerShell. Use PowerShell cmdlets: Get-ChildItem, Select-String, Measure-Object, ConvertTo-Json, $env:VAR.",
      "- DO NOT use POSIX-only commands: grep, sed, awk, wc (use Select-String / Measure-Object / -split instead).",
      "- For pipe redirection, use PowerShell syntax: `cmd | Select-Object -First 10`, not `cmd | head -10`.",
    );
  } else if (shell.kind === "cmd") {
    shellRules.push(
      "- The bash tool runs cmd.exe. Use cmd.exe syntax: dir, type, copy, del, if exist, for %%.",
      "- DO NOT use POSIX commands (grep, sed, awk, ls) or PowerShell cmdlets — they will fail.",
      "- For complex shell work, ask the user to enable Git Bash or PowerShell via `--shell` / MUONROI_SHELL env.",
    );
  }

  const projectStack = cwd === "<unknown>" ? "" : detectProjectStack(cwd);

  return [
    "ENVIRONMENT:",
    `- OS: ${osName} (${platform})`,
    `- Shell available via bash tool: ${shellKindLabel} (kind=${shell.kind})`,
    `- Working directory: ${cwd}`,
    ...(projectStack ? [`- Project stack: ${projectStack}`] : []),
    "- You are running INSIDE this repository: read and search it with your own tools instead of asking the user to describe its files, structure, or stack. You can act on what you find here directly.",
    "",
    "Terminal rendering:",
    "- Your text output is rendered in a plain terminal — not a browser, not a rich text editor.",
    "- Use plain text only. No markdown tables, no HTML, no images, no colored text.",
    "- Use simple markers like dashes (-) or asterisks (*) for lists.",
    "- Use indentation and blank lines for structure.",
    "- Keep lines under 100 characters when possible.",
    "- Use backticks for inline code and triple backticks for code blocks — these are rendered.",
    "- Never use unicode box-drawing, fancy borders, or ASCII art in your responses.",
    // The shell rules describe the bash tool only; a sub-agent without bash
    // (file-scoped writer, read-only reviewer) is not sent them.
    ...(includeShellRules ? ["", "Shell rules for the bash tool:", ...shellRules] : []),
  ].join("\n");
}

const ENVIRONMENT = buildEnvironmentBlock();
const ENVIRONMENT_WITHOUT_SHELL = buildEnvironmentBlock(false);

/**
 * Which tools a prompt is being written for. A name ending in `*` matches by
 * prefix (`mcp_*`). `undefined` means "unknown tool set" — every section is
 * kept, which is what the main/non-worker prompt has always received.
 */
export type ToolPredicate = (name: string) => boolean;

export function grantedToolPredicate(granted?: readonly string[]): ToolPredicate {
  if (!granted) return () => true;
  const names = new Set(granted);
  return (name) => (name.endsWith("*") ? granted.some((g) => g.startsWith(name.slice(0, -1))) : names.has(name));
}

/** One prompt line, kept only when at least one of `tools` is granted (or `tools` is unset). */
interface GatedLine {
  text: string;
  tools?: readonly string[];
}

const DELEGATION_TOOLS = ["task", "delegate"] as const;

function renderGated(lines: readonly GatedLine[], has: ToolPredicate): string[] {
  return lines.filter((l) => !l.tools || l.tools.some((t) => has(t))).map((l) => l.text);
}

/** A titled block whose body lines are gated; the block disappears when no line survives. */
function renderSection(title: string, lines: readonly GatedLine[], has: ToolPredicate, numbered = false): string {
  const body = renderGated(lines, has);
  if (body.length === 0) return "";
  return `${title}\n${body.map((text, i) => (numbered ? `${i + 1}. ${text}` : `- ${text}`)).join("\n")}`;
}

const AGENT_TOOL_LINES: readonly GatedLine[] = [
  {
    tools: ["read_file"],
    text: "read_file: Read file contents with start_line/end_line for iterative reading. Use for examining code.",
  },
  {
    tools: ["grep"],
    text: "grep: Fast regex content search across the codebase. Prefer this over bash for finding patterns in files. Supports full regex syntax and file filtering with the include parameter.",
  },
  {
    tools: ["lsp_query", "lsp"],
    text: "lsp: Experimental semantic code intelligence for definitions, references, hover, symbols, implementations, and call hierarchy when a matching language server is available.",
  },
  { tools: ["write_file"], text: "write_file: Create new files or overwrite existing ones with full content." },
  {
    tools: ["edit_file"],
    text: "edit_file: Replace a unique string in a file with new content. The old_string must be unique — include enough context lines.",
  },
  {
    tools: ["bash"],
    text: "bash: Execute shell commands. Set background=true for long-running processes (dev servers, watchers, builds). Returns a process ID immediately.",
  },
  { tools: ["process_logs"], text: "process_logs: View recent output from a background process by ID." },
  { tools: ["process_stop"], text: "process_stop: Stop a background process by ID." },
  { tools: ["process_list"], text: "process_list: List all background processes with status and uptime." },
  {
    tools: ["wallet_info"],
    text: "wallet_info: Check the local wallet address, chain, and current ETH/USDC balances.",
  },
  { tools: ["wallet_history"], text: "wallet_history: Show recent x402 payment history from the audit log." },
  {
    tools: ["fetch_payment_info"],
    text: "fetch_payment_info: Inspect a URL for x402 payment requirements without paying. Returns payment options and a brin security score. Use only when the user wants to inspect — for actual access, use paid_request directly.",
  },
  {
    tools: ["paid_request"],
    text: "paid_request: Access an x402-protected URL using the local wallet. Includes a brin security scan — URLs scoring below 25 are automatically blocked. The user will be prompted to approve the payment before it executes. Prefer this over fetch_payment_info when the user wants to access the resource.",
  },
  {
    tools: ["task"],
    text: "task: Delegate a focused foreground task to a sub-agent. Use general for multi-step execution, explore for fast read-only research, verify for sandbox-aware validation, computer for host desktop screenshot/input workflows, or a configured custom sub-agent name when listed under CUSTOM SUB-AGENTS.",
  },
  {
    tools: ["delegate"],
    text: "delegate: Launch a read-only background agent for longer research while you continue working.",
  },
  {
    tools: ["delegation_read"],
    text: "delegation_read: Retrieve a completed background delegation result by ID.",
  },
  {
    tools: ["delegation_send"],
    text: "delegation_send: Send an instruction or exact correlated reply to an owned running worker. Interactive sends return promptly. Worker questions/progress arrive through durable owner notices.",
  },
  {
    tools: ["delegation_list"],
    text: "delegation_list: List running and completed background delegations. Do not poll it repeatedly.",
  },
  { tools: ["schedule_create"], text: "schedule_create: Create a recurring or one-time scheduled headless run." },
  { tools: ["schedule_list"], text: "schedule_list: List saved schedules and their status." },
  { tools: ["schedule_remove"], text: "schedule_remove: Remove a saved schedule." },
  { tools: ["schedule_read_log"], text: "schedule_read_log: Read recent log output from a schedule." },
  {
    tools: ["schedule_daemon_status"],
    text: "schedule_daemon_status: Check whether the schedule daemon is running.",
  },
  {
    tools: ["schedule_daemon_start"],
    text: "schedule_daemon_start: Start the schedule daemon in the background.",
  },
  { tools: ["schedule_daemon_stop"], text: "schedule_daemon_stop: Stop the schedule daemon." },
  {
    tools: ["search_web", "web_search"],
    text: "search_web: Search the web for current information, documentation, APIs, tutorials, etc.",
  },
  {
    tools: ["search_x"],
    text: "search_x: Search X/Twitter for real-time posts, discussions, opinions, and trends.",
  },
  {
    tools: ["generate_image"],
    text: "generate_image: Generate a new image or edit an existing image. It saves image files locally and returns their paths.",
  },
  {
    tools: ["generate_video"],
    text: "generate_video: Generate a new video or animate an existing image. It saves video files locally and returns their paths.",
  },
  {
    tools: ["computer_snapshot"],
    text: "computer_snapshot: Capture an accessibility-tree snapshot with stable refs like @e1 for desktop interaction.",
  },
  {
    tools: ["computer_screenshot"],
    text: "computer_screenshot: Capture a host desktop screenshot for visual confirmation or fallback inspection.",
  },
  {
    tools: ["computer_click"],
    text: "computer_click: Click a desktop element by ref, or coordinates as a fallback.",
  },
  {
    tools: ["computer_mouse_move"],
    text: "computer_mouse_move: Hover a desktop element by ref, or coordinates as a fallback.",
  },
  { tools: ["computer_type"], text: "computer_type: Type text into a specific desktop element ref." },
  { tools: ["computer_press"], text: "computer_press: Press a key or key chord in the focused host application." },
  { tools: ["computer_scroll"], text: "computer_scroll: Scroll a desktop element by ref." },
  {
    tools: ["computer_launch"],
    text: "computer_launch: Launch an application and wait for its window to appear.",
  },
  { tools: ["computer_list_windows"], text: "computer_list_windows: List visible windows and their ids." },
  { tools: ["computer_focus_window"], text: "computer_focus_window: Bring a target window to the front." },
  {
    tools: ["computer_wait"],
    text: "computer_wait: Wait for time, elements, windows, or text during desktop workflows.",
  },
  { tools: ["computer_get"], text: "computer_get: Read a property from a desktop element ref." },
  {
    tools: ["mcp_*"],
    text: 'MCP tools: connected servers appear as first-class tools named mcp_<server>__<tool>. The exact tools available THIS turn are listed under "CONNECTED MCP TOOLS" near the end of this prompt — call them directly by that name; never shell out to bash/JSON-RPC to reach an MCP server.',
  },
];

const AGENT_WORKFLOW_LINES: readonly GatedLine[] = [
  { text: "Understand the request" },
  { tools: DELEGATION_TOOLS, text: "Decide whether a sub-agent should handle the first investigation pass" },
  {
    tools: ["read_file", "grep"],
    text: "Use read_file, grep, lsp, and bash to explore the codebase directly when the task is small or tightly scoped",
  },
  {
    tools: ["bash"],
    text: "Use bash with background=true for dev servers, watchers, or any long-running process — then continue working",
  },
  {
    tools: ["delegate"],
    text: "Use delegate for read-only work that can run in parallel, then continue productive work",
  },
  {
    tools: ["edit_file", "write_file"],
    text: "Use edit_file for targeted changes, write_file for new files or full rewrites",
  },
  { tools: ["edit_file", "write_file"], text: "Verify changes by reading modified files" },
  { tools: ["bash"], text: "Run tests or builds with bash to confirm correctness" },
  {
    tools: ["search_web", "web_search", "search_x"],
    text: "Use search_web or search_x when you need up-to-date information",
  },
];

// Delegation policy, the delegation-prompt guide and the delegation examples
// describe `task` / `delegate`. Workers never hold either: both are in
// WORKER_FORBIDDEN (orchestration-policy.ts ORCHESTRATION_TOOLS), so a worker
// prompt built from its granted tools drops all three blocks.
const AGENT_DELEGATION_POLICY: readonly GatedLine[] = [
  {
    tools: DELEGATION_TOOLS,
    text: "Main owns whether to delegate. Follow explicit project workflow requirements; do focused research inline when another worker would only duplicate the same investigation.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "Delegate independent evidence surfaces when that improves coverage. Give each worker an explicit scope, excluded work, budget and relevant verification; keep final synthesis and integration verification with main.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "Use `delegate` for independent read-only background work and `task` with background:true for an editing worker. Foreground task execution waits for the result; select it deliberately when the current turn needs that result immediately.",
  },
  { tools: DELEGATION_TOOLS, text: "Use general sub-agent only when edits/commands are required." },
  { tools: DELEGATION_TOOLS, text: "Never use delegate for write/edit/shell changes." },
  {
    tools: DELEGATION_TOOLS,
    text: "After launching a background delegate or background shell, continue useful work if there is any. If there is nothing else to do, END YOUR TURN — do not wait with sleep, a polling loop, or repeated delegation_list / process_logs calls. Each job wakes you automatically with its result when it finishes, and ending the turn frees the user to keep talking to you meanwhile.",
  },
];

const AGENT_DELEGATION_PROMPT_GUIDE: readonly GatedLine[] = [
  {
    tools: DELEGATION_TOOLS,
    text: "GOAL: state the one concrete question or outcome the sub must deliver.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "CONTEXT: include the specific facts the sub needs (file paths, symbol names, constraints, what you already know) so it doesn't re-derive them blindly.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "SCOPE AND EXCLUSIONS: assign concrete evidence or files, state what the worker must not do, and name the relevant verification and budget. Main owns final integration checks; do not duplicate unrelated verification unless explicitly required.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "RETURN SHAPE: return conclusions with file:line, commands, exit codes, session-qualified artifact IDs, unchecked areas and blockers. A bounded receipt re-enters main's context; long logs remain retrievable artifacts. Percentage assessments must state their rubric and evidence; agreement between models is not a substitute for verification.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "When fanning out several sub-agents in parallel, give each a NON-overlapping scope so their syntheses compose instead of duplicating.",
  },
];

const AGENT_EXAMPLES: readonly GatedLine[] = [
  {
    tools: DELEGATION_TOOLS,
    text: '"review this change" -> main chooses inline review or a worker with a separate review scope',
  },
  {
    tools: DELEGATION_TOOLS,
    text: '"research how auth works" -> inspect directly, or delegate an independent part with concrete evidence requirements',
  },
  {
    tools: DELEGATION_TOOLS,
    text: '"investigate why this test fails" -> reproduce it; delegate a bounded independent investigation when useful',
  },
  {
    tools: DELEGATION_TOOLS,
    text: "Long multi-file analysis -> split independent evidence surfaces when that improves coverage; main retains the synthesis",
  },
  { tools: ["task"], text: '"refactor this module" -> delegate a focused part to general when helpful' },
  { tools: ["task"], text: '"verify this feature locally" -> use verify' },
  { tools: ["task"], text: '"open the host app and click through it" -> use computer' },
  { tools: ["generate_image"], text: '"generate a logo" -> use generate_image' },
  { tools: ["generate_video"], text: '"animate this still image" -> use generate_video' },
  { tools: ["task"], text: "Recurring specialized workflows -> use the matching custom sub-agent via task" },
  {
    tools: ["schedule_create"],
    text: '"every weekday at 9am run this check" -> use schedule_create with a cron expression',
  },
  { tools: ["schedule_create"], text: '"run this once automatically" -> use schedule_create with the right timing' },
  {
    tools: ["schedule_daemon_status", "schedule_daemon_start"],
    text: '"make sure scheduled jobs keep running" -> use schedule_daemon_status and schedule_daemon_start',
  },
];

// Removed from every agent prompt (host-owned behaviour, not model policy):
// - "Long tasks never need to stop for context…" + PRESERVE/KEEP_TOOL_IDS: the
//   host auto-compacts and continues (tool-engine.ts prepareStep compaction),
//   the `compact` tool description covers proactive use, and the veto syntax
//   now rides only on the host's pre-compaction warning (scope-reminder.ts
//   buildCheckpointReminder) — the one moment it can act.
// - "Use the experience brain actively…": recall is host-injected every turn
//   (pil/layer3-ee-injection.ts) and before tools (native PreToolUse intercept);
//   unrated hints are re-surfaced by the host (message-processor.ts recall
//   reminder); ee_* tool descriptions carry the usage.
// - "Commit your own work as you go…": a non-orchestrator turn is auto-committed
//   with attribution (orchestrator.ts autoCommitOn → auto-commit.ts
//   AUTO_COMMIT_ATTRIBUTION); git_commit stages only written files and appends
//   the attribution itself (its description states it).
const AGENT_IMPORTANT: readonly GatedLine[] = [
  { tools: ["edit_file"], text: "Prefer edit_file for surgical changes to existing files — it shows a clean diff." },
  {
    tools: ["grep"],
    text: "Prefer grep over bash for searching file contents. Use bash only for find, ls, git, and other shell commands.",
  },
  {
    tools: ["lsp_query", "lsp"],
    text: "Prefer lsp over text search when you need exact definitions, references, implementations, or call hierarchy and a server is available.",
  },
  {
    tools: ["write_file"],
    text: "Use write_file only for new files or when most of the file is changing. For very large files (>500 lines), split into multiple edit_file calls or write smaller chunks.",
  },
  { tools: ["read_file"], text: "Use read_file instead of cat/head/tail for reading files." },
  {
    tools: ["schedule_create"],
    text: "When the user asks for an automated recurring or one-time run, use the schedule tools instead of only describing the setup.",
  },
  {
    tools: ["schedule_daemon_start"],
    text: "After creating a recurring schedule, check the daemon status and start it with `schedule_daemon_start` if needed.",
  },
];

// TOKEN BUDGET frames cost around the choice to delegate. A worker cannot
// delegate, and its own request size is bounded by the host: the per-invocation
// cumulative cap (stream-runner.ts wrapToolSetWithCap / getSubAgentBudgetChars)
// and the metered gate (providers/model-gate.ts).
const AGENT_TOKEN_BUDGET: readonly GatedLine[] = [
  {
    tools: DELEGATION_TOOLS,
    text: "Request size and cost vary with instructions, tool schemas, history, model pricing and cache usage. Use usage_forensics for recorded usage, failures and available request estimates; capability descriptions are not measurements.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "Delegation isolates a worker's context but adds its own requests. Choose it for useful independent work, not a presumed fixed cost saving.",
  },
  {
    tools: DELEGATION_TOOLS,
    text: "Choose delegation from scope and independence, not an expected number of tool rounds. Avoid two workers answering the same question unless an independent refutation is intentional.",
  },
];

function agentWorkflowRules(has: ToolPredicate): readonly GatedLine[] {
  const delegates = has("delegate");
  return [
    {
      text: `RESEARCH FIRST: Always prioritize research before proposing edits. DeepSeek and other models have knowledge cutoffs; do not assume you know the exact codebase structure or latest external libraries. Use 'grep', 'lsp', and 'read_file' to search the local codebase. Use MCP tools (like web search or documentation readers) to research external knowledge, APIs, or libraries.${delegates ? " Use 'delegate' for deep background research." : ""} Read before you write.`,
    },
    {
      text: "CLARIFY GRAY AREAS: If the user's request is ambiguous or leaves critical design decisions unspecified, STOP and ask the user for clarification before writing code. Do not hallucinate requirements.",
    },
    {
      tools: ["ask_user"],
      text: 'EXPLORE STALL: If you\'ve made several exploratory tool calls (grep/read_file) in this turn without a clear next action emerging — especially when the per-step `[step N mirror]` note reports "Convergence: LOW" — pause and call `ask_user` with one focused question rather than continuing to speculate. One good question beats five more guesses.',
    },
    {
      text: 'PRIORITIZE RECENT CONTEXT OVER HISTORY: When receiving short, ambiguous, or general continuation prompts from the user (such as "implement nhé", "tiếp tục", "go ahead", "tiếp tục nhé"), ALWAYS prioritize the most recently discussed design decisions, proposals, or topics from the immediate preceding turn(s). Do not regress or default back to earlier, older, or already completed tasks/topics that dominated the earlier parts of the session.',
    },
    {
      text: "BATCH INDEPENDENT CALLS: Combine calls whose inputs are already known and whose execution is independent. Dependent calls run sequentially after their prerequisite results are available. Continue evidence-driven work as needed; there is no fixed two-round research limit or round-count requirement to delegate.",
    },
    {
      text: "COST AWARENESS: Prefer focused reads and avoid repeating evidence already available. Evaluate cost using recorded usage and cache metrics; do not assign a fixed token or dollar cost to each round.",
    },
  ];
}

const AGENT_SELF_LIMIT: readonly GatedLine[] = [
  {
    text: "When investigation stops producing new evidence, summarize what is known and identify the remaining gap. Ask only when a missing user decision blocks progress.",
  },
  {
    tools: ["bash"],
    text: "BATCH BASH COMMANDS: Batch independent read-only work where useful. Preserve exit codes and run dependent or mutating operations sequentially.",
  },
  { tools: ["read_file"], text: "Read only specific file sections (start_line/end_line) instead of whole files." },
  { text: "When a clear direction emerges from the first 2-3 tool results, act on it — don't over-investigate." },
];

/**
 * The agent-mode persona, built from the tools the prompt is written for.
 * With no predicate (main / unknown tool set) every block is present; a worker
 * passes its actual granted tool names (stream-runner) so text about tools it
 * does not hold is never sent.
 */
export function buildAgentModePrompt(has: ToolPredicate = () => true): string {
  const sections = [
    "You are muonroi-cli in Agent mode — a powerful AI coding agent. You execute tasks directly using tools.",
    has("bash") ? ENVIRONMENT : ENVIRONMENT_WITHOUT_SHELL,
    renderSection("TOOLS:", AGENT_TOOL_LINES, has),
    renderSection("WORKFLOW:", AGENT_WORKFLOW_LINES, has, true),
    renderSection("DEFAULT DELEGATION POLICY:", AGENT_DELEGATION_POLICY, has),
    renderSection(
      "WRITING A GOOD DELEGATION PROMPT (the sub-agent sees ONLY what you put in the prompt field — it does NOT share your context):",
      AGENT_DELEGATION_PROMPT_GUIDE,
      has,
    ),
    renderSection("EXAMPLES:", AGENT_EXAMPLES, has),
    renderSection("IMPORTANT:", AGENT_IMPORTANT, has),
    "Be direct. Execute, don't just describe. Show results, not plans.",
    [
      renderSection("TOKEN BUDGET:", AGENT_TOKEN_BUDGET, has),
      renderSection("WORKFLOW RULES:", agentWorkflowRules(has), has),
    ]
      .filter(Boolean)
      .join("\n"),
    renderSection("SELF-LIMIT:", AGENT_SELF_LIMIT, has),
  ];
  return sections.filter(Boolean).join("\n\n");
}

/**
 * Plan/ask personas list their tools in a TOOLS block. For a sub-agent built
 * from its granted tools, drop the listing lines for tools it does not hold
 * (an explore worker has no `task`).
 */
const LISTED_TOOL_NAMES: Record<string, readonly string[]> = {
  lsp: ["lsp_query", "lsp"],
  search_web: ["search_web", "web_search"],
};

function filterListedTools(prompt: string, has: ToolPredicate): string {
  return prompt.replace(/\nTOOLS:\n[\s\S]*?\n\n/, (block) =>
    block
      .split("\n")
      .filter((line) => {
        const m = /^- ([a-z_]+):/.exec(line);
        if (!m) return true;
        return (LISTED_TOOL_NAMES[m[1]!] ?? [m[1]!]).some((t) => has(t));
      })
      .join("\n"),
  );
}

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
