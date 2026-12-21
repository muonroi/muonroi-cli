/** Locate the .NET SDK and discover and install building-block templates. */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { logger } from "../utils/logger.js";

// ---------------------------------------------------------------------------
// Dotnet detection helpers (task 6.1 + 6.2)
// ---------------------------------------------------------------------------

export interface BBTemplateInfo {
  shortName: string;
  nugetId: string;
  version: string;
}

/**
 * Known BB template package descriptors with pinned versions.
 * Update these constants when bumping to a newer published nupkg version on NuGet.org.
 * `userSettings.bbTemplateVersions` can override at runtime.
 *
 * `minSdkMajor` is the minimum dotnet SDK major version that ships a runtime
 * matching the template's embedded `<TargetFramework>`. Verified from NuGet
 * nuspec target frameworks 2026-05-19:
 *   - Muonroi.BaseTemplate@1.0.0-alpha.3 → group targetFramework="net9.0"
 *   - Muonroi.Modular.Template@1.10.0    → net8 LTS line (no nuspec TFM)
 *   - Muonroi.Microservices.Template@1.10.0 → net8 LTS line (no nuspec TFM)
 * SDK 10 is forward-compatible with net8/9 targets, so users on SDK 10 can
 * install + scaffold all three; the floor is what blocks SDK 7 / 6.
 */
export const BB_TEMPLATE_PACKAGES: ReadonlyArray<Omit<BBTemplateInfo, "shortName"> & { minSdkMajor: number }> = [
  { nugetId: "Muonroi.BaseTemplate", version: "1.0.0-alpha.3", minSdkMajor: 9 },
  { nugetId: "Muonroi.Modular.Template", version: "1.10.0", minSdkMajor: 8 },
  { nugetId: "Muonroi.Microservices.Template", version: "1.10.0", minSdkMajor: 8 },
];

/** Parse "10.0.201" / "8.0.404" → 10 / 8. Returns null on garbage input. */
export function parseDotnetMajor(version: string | null): number | null {
  if (!version) return null;
  const m = version.match(/^(\d+)\./);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

/** Look up the min SDK major for a given nugetId. Returns null if unknown. */
export function getMinSdkMajor(nugetId: string): number | null {
  return BB_TEMPLATE_PACKAGES.find((p) => p.nugetId === nugetId)?.minSdkMajor ?? null;
}

/**
 * Maps NuGet package id → actual `dotnet new` shortName as registered by the
 * published template.json. Verified empirically against NuGet 2026-05-16:
 *   Muonroi.BaseTemplate@1.0.0-alpha.3   → mr-base-sln
 *   Muonroi.Modular.Template@1.10.0       → mr-mod-sln
 *   Muonroi.Microservices.Template@1.10.0 → mr-micro-sln
 *
 * Note: each package also registers ancillary templates (e.g. tenant-service,
 * tenant-site-module). The CLI only consumes the *-sln entry points; the
 * ancillary templates are out-of-scope for /ideal scaffold.
 */
const NUGET_TO_SHORTNAME: Record<string, string> = {
  "Muonroi.BaseTemplate": "mr-base-sln",
  "Muonroi.Modular.Template": "mr-mod-sln",
  "Muonroi.Microservices.Template": "mr-micro-sln",
};

/**
 * Reverse lookup: dotnet shortName → NuGet package id.
 * Used by `src/ee/bb-design.ts` to map an EE recipe's shortName back to
 * the canonical nugetId for `dotnet new install`.
 */
export const SHORTNAME_TO_NUGET: Record<string, string> = Object.fromEntries(
  Object.entries(NUGET_TO_SHORTNAME).map(([k, v]) => [v, k]),
);

/**
 * Windows shells resolve `dotnet` to `dotnet.exe` via PATHEXT lookup, which
 * spawnSync only does when `shell: true` is passed. Without it, the
 * "command not found" branch fires even though `dotnet --version` works
 * fine in a terminal. POSIX shells don't need this flag.
 */
const NEEDS_SHELL = process.platform === "win32";

/**
 * Common dotnet install locations checked as a fallback when `dotnet --version`
 * via PATH fails. Some users have dotnet installed system-wide but the TUI
 * inherits a PATH from a shell where the install dir wasn't added (e.g. a
 * bare cmd.exe launched without the system profile loaded).
 */
const fsExistsSync = existsSync;

/**
 * Walks `root` recursively (depth-limited) to find the most likely "primary"
 * .csproj file — the one a user would target for `dotnet add package`.
 *
 * Empirically verified against published BB templates 2026-05-19 by manually
 * scaffolding into /tmp/muonroi-scaffold-test-851:
 *   mr-micro-sln (Muonroi.Microservices.Template@1.10.0) →
 *     - src/Gateways/<App>.Gateway/<App>.Gateway.csproj         (Sdk="Web")
 *     - src/Services/<App>.Catalog/<App>.Catalog.csproj         (Sdk="Web")
 *     - src/Services/<App>.Core/<App>.Core.csproj
 *     - src/Services/<App>.Data/<App>.Data.csproj
 *   mr-mod-sln (Muonroi.Modular.Template@1.10.0) →
 *     - src/Host/<App>.Host/<App>.Host.csproj                   (Sdk="Web")
 *     - src/Modules/Catalog/<App>.Modules.Catalog.csproj
 *     - src/Modules/Identity/<App>.Modules.Identity.csproj
 *     - src/Shared/<App>.Kernel/<App>.Kernel.csproj
 *     - src/Shared/<App>.Shared/<App>.Shared.csproj
 *
 * Heuristic priority (highest first):
 *   1. Skip noise dirs (bin, obj, .git, node_modules, .vs, .vscode)
 *   2. Exclude test projects (.Tests / .Test / .Specs suffix)
 *   3. Prefer Web SDK csproj (Sdk="Microsoft.NET.Sdk.Web" inside <Project>)
 *   4. Within Web SDK group, prefer paths containing /Gateway/ or /Host/
 *      (entry-project convention)
 *   5. Tie-break by shallowest depth, then alphabetical
 *
 * Returns absolute path or null if no csproj found under root.
 */
export interface FindCsprojFs {
  readdir: (p: string) => Array<{ name: string; isDir: boolean; isFile: boolean }>;
  readFile: (p: string) => string;
}

const defaultFindCsprojFs: FindCsprojFs = {
  readdir: (p: string) =>
    readdirSync(p, { withFileTypes: true, encoding: "utf8" }).map((e) => ({
      name: String(e.name),
      isDir: e.isDirectory(),
      isFile: e.isFile(),
    })),
  readFile: (p: string) => readFileSync(p, "utf8"),
};

export function findPrimaryCsproj(
  root: string,
  maxDepth = 6,
  fsAdapter: FindCsprojFs = defaultFindCsprojFs,
): string | null {
  const skipDirs = new Set(["bin", "obj", ".git", "node_modules", ".vs", ".vscode"]);
  const candidates: Array<{
    absPath: string;
    depth: number;
    isTest: boolean;
    isWebSdk: boolean;
    isEntry: boolean;
  }> = [];

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: ReturnType<FindCsprojFs["readdir"]>;
    try {
      entries = fsAdapter.readdir(dir);
    } catch (err) {
      logger.debug("cli", "[dotnet-discovery] enumerate project files failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    for (const e of entries) {
      if (e.isDir) {
        if (skipDirs.has(e.name)) continue;
        walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile && e.name.endsWith(".csproj")) {
        const stem = e.name.slice(0, -".csproj".length);
        const isTest = /\.(Tests?|Specs)$/i.test(stem);
        const absPath = path.join(dir, e.name);
        let isWebSdk = false;
        try {
          isWebSdk = /Sdk="Microsoft\.NET\.Sdk\.Web"/.test(fsAdapter.readFile(absPath));
        } catch (err) {
          logger.debug("cli", "[dotnet-discovery] read project SDK failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          /* unreadable — leave as non-web */
        }
        const isEntry = /[/\\](Gateway|Host)s?[/\\]/i.test(absPath);
        candidates.push({ absPath, depth, isTest, isWebSdk, isEntry });
      }
    }
  }
  walk(root, 0);

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1;
    if (a.isWebSdk !== b.isWebSdk) return a.isWebSdk ? -1 : 1;
    if (a.isEntry !== b.isEntry) return a.isEntry ? -1 : 1;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.absPath.localeCompare(b.absPath);
  });
  return candidates[0]?.absPath ?? null;
}

function getDotnetFallbackPaths(): string[] {
  if (process.platform !== "win32") return ["/usr/local/share/dotnet/dotnet", "/usr/share/dotnet/dotnet"];
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  return [
    "C:\\Program Files\\dotnet\\dotnet.exe",
    "C:\\Program Files (x86)\\dotnet\\dotnet.exe",
    ...(home ? [path.join(home, ".dotnet", "dotnet.exe")] : []),
  ];
}

/**
 * Last-resolved absolute path to dotnet, when PATH-based lookup failed and we
 * had to fall back. Set by detectDotnet on success-via-fallback so callers
 * (installBBTemplates, `dotnet new`, `dotnet add package`, etc.) can re-use
 * the same binary instead of re-discovering on every spawn.
 */
let _resolvedDotnetPath: string | null = null;

/** Diagnostic — last spawn attempt result, for surfacing in errors. */
let _lastDotnetDetectDiagnostic: string = "";

/**
 * Task 6.1 — Detect dotnet SDK availability via spawnSync.
 * Returns the dotnet version string, or null if not found.
 *
 * Strategy:
 *   1. Try `dotnet --version` via PATH (with shell:true on Windows).
 *   2. If that fails, walk common install locations and call them directly
 *      by absolute path. If any one returns version, remember it for reuse.
 *   3. On total failure, populate _lastDotnetDetectDiagnostic so the
 *      "SDK not found" error can show the user *why* (status, stderr).
 */
export function detectDotnet(): string | null {
  _resolvedDotnetPath = null;
  let pathDiag = "";
  try {
    const result = spawnSync("dotnet", ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      shell: NEEDS_SHELL,
    });
    if (result.status === 0 && result.stdout) {
      return result.stdout.trim();
    }
    pathDiag =
      `PATH lookup: status=${result.status} ` +
      `stderr=${(result.stderr ?? "").trim().slice(0, 120) || "(empty)"} ` +
      `error=${result.error?.message ?? "(none)"}`;
  } catch (err) {
    pathDiag = `PATH lookup threw: ${err instanceof Error ? err.message : String(err)}`;
  }

  // Fallback — try absolute paths
  const fallbackTries: string[] = [];
  for (const candidate of getDotnetFallbackPaths()) {
    if (!fsExistsSync(candidate)) {
      fallbackTries.push(`${candidate}: not present`);
      continue;
    }
    try {
      const result = spawnSync(candidate, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        shell: false,
      });
      if (result.status === 0 && result.stdout) {
        _resolvedDotnetPath = candidate;
        _lastDotnetDetectDiagnostic = `${pathDiag} | fallback: ${candidate} ok`;
        return result.stdout.trim();
      }
      fallbackTries.push(`${candidate}: status=${result.status}`);
    } catch (err) {
      fallbackTries.push(`${candidate}: threw ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  _lastDotnetDetectDiagnostic = `${pathDiag} | fallbacks: ${fallbackTries.join("; ")}`;
  return null;
}

/** Returns the absolute dotnet path discovered via fallback, or "dotnet" for normal PATH use. */
export function getDotnetCommand(): string {
  return _resolvedDotnetPath ?? "dotnet";
}

/**
 * Whether to wrap spawnSync in a shell. We need shell:true on Windows ONLY when
 * relying on PATHEXT resolution of the literal "dotnet". When we have an
 * absolute resolved path (e.g. "C:\\Program Files\\dotnet\\dotnet.exe"), shell:true
 * triggers a quoting bug — cmd.exe splits the path at the first space and
 * fails with "'C:\\Program' is not recognized". Use shell:false in that case.
 */
function dotnetSpawnShell(): boolean {
  return NEEDS_SHELL && _resolvedDotnetPath === null;
}

/** Test-only / diagnostic accessor. */
export function getDotnetDiagnostic(): string {
  return _lastDotnetDetectDiagnostic;
}

/**
 * HEAD-check the NuGet flatcontainer index for a package id. Manually verified
 * 2026-05-19 against Muonroi.Ui.Engine.Mvc (404) vs Muonroi.AspNetCore (200):
 * each HEAD returns in 250-400ms vs the 5-10s timeout `dotnet add package`
 * suffers when a 404 is discovered mid-resolution.
 *
 * On any error (DNS, abort, offline) → returns true so the dotnet command
 * runs and reports the real error. Pre-validation is an optimization, not a
 * gate.
 */
export async function isPackageOnNuGet(pkgId: string, timeoutMs = 3000): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const url = `https://api.nuget.org/v3-flatcontainer/${pkgId.toLowerCase()}/index.json`;
    const res = await fetch(url, { method: "HEAD", signal: ctl.signal });
    return res.ok;
  } catch (err) {
    logger.debug("cli", "[dotnet-discovery] probe template package availability failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Task 6.2 — Detect which BB templates are installed by parsing `dotnet new list`.
 * Returns map of nugetId → shortName for installed templates.
 */
export function detectInstalledBBTemplates(): Map<string, string> {
  const result = spawnSync(getDotnetCommand(), ["new", "list"], {
    encoding: "utf8",
    timeout: 15000,
    shell: dotnetSpawnShell(),
  });
  const installed = new Map<string, string>();
  if (result.status !== 0 || !result.stdout) return installed;

  const lines = result.stdout.split("\n");
  for (const [nugetId, expectedShort] of Object.entries(NUGET_TO_SHORTNAME)) {
    // Match by known shortName or NuGet id in the output
    const found = lines.some(
      (l) => l.toLowerCase().includes(expectedShort.toLowerCase()) || l.toLowerCase().includes(nugetId.toLowerCase()),
    );
    if (found) {
      installed.set(nugetId, expectedShort);
    }
  }
  return installed;
}

/**
 * Task 6.2 — Install BB dotnet templates from NuGet with pinned versions.
 * Returns true if install succeeded, false if NuGet unreachable.
 *
 * When `nugetIds` is provided, installs ONLY those packages (selective install
 * triggered by EE-driven BB design — Plan 23-01b). When omitted, installs all
 * `BB_TEMPLATE_PACKAGES` (back-compat for legacy callers and tests).
 *
 * Each package is installed individually as `Pkg@version` (canonical separator
 * since dotnet 8; `::` is deprecated in dotnet 9+) so a single failure (e.g.
 * one version yanked) does not abort the whole batch.
 *
 * Exit code 106 ("template package already installed") is treated as success —
 * the package being available is what we need, regardless of whether this call
 * installed it or it was already there.
 */
export function installBBTemplates(nugetIds?: string[]): boolean {
  const targets =
    nugetIds && nugetIds.length > 0
      ? BB_TEMPLATE_PACKAGES.filter((p) => nugetIds.includes(p.nugetId))
      : BB_TEMPLATE_PACKAGES;
  let allOk = true;
  for (const pkg of targets) {
    const ref = pkg.version === "latest" ? pkg.nugetId : `${pkg.nugetId}@${pkg.version}`;
    const result = spawnSync(getDotnetCommand(), ["new", "install", ref], {
      encoding: "utf8",
      timeout: 60000,
      shell: dotnetSpawnShell(),
    });
    // Plan 23-fix: `dotnet new install` can print warnings about stale template
    // paths (e.g. `Failed to scan D:\Personal\Project\Foo`) and STILL succeed,
    // yet exit non-zero on some SDK builds. Treat any of the following as success:
    //   - status === 0
    //   - status === 106 (legacy "already installed" code)
    //   - stdout contains "is already installed"
    //   - stdout contains "Success:" (canonical success marker emitted before
    //     the per-template summary table — present even when scan warnings fire)
    const stdout = result.stdout ?? "";
    const success =
      result.status === 0 ||
      result.status === 106 ||
      stdout.includes("is already installed") ||
      stdout.includes("Success:");
    if (!success) {
      process.stderr.write(`[init-new] dotnet new install failed (${ref}): ${result.stderr ?? "unknown error"}\n`);
      allOk = false;
    }
  }
  return allOk;
}
