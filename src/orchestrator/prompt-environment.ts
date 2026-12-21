/** Describe the workspace, platform and available shell to the model. */
import * as fs from "node:fs";
import { logger } from "../utils/logger.js";
import { resolveShell } from "../utils/shell.js";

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
    } catch (err) {
      logger.debug("orchestrator", "[prompt-environment] read working directory failed", {
        error: err instanceof Error ? err.message : String(err),
      });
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

export const ENVIRONMENT = buildEnvironmentBlock();
export const ENVIRONMENT_WITHOUT_SHELL = buildEnvironmentBlock(false);
