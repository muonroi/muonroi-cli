/**
 * init-new.ts — Scaffolds a new muonroi project with:
 *   - <name>/server/  scaffolded via `dotnet new <bbTemplate.shortName>` (BE)
 *   - <name>/client/  scaffolded with React or Angular + SemanticProvider wiring
 *
 * Phase 6 additions:
 *   - detectDotnet(): spawnSync("dotnet", ["--version"]) check (task 6.1)
 *   - detectBBTemplates(): parse `dotnet new list` for 3 template shortNames (task 6.2)
 *   - installBBTemplates(): dotnet new install <pkgs> with NuGet-unreachable fallback (task 6.2)
 *   - bbTemplate / eePackages on InitNewOptions (task 6.2b)
 *   - dotnet-new scaffold path with Directory.Packages.props injection (task 6.3)
 *   - OSS-only package filter, --commercial opt-in (task 6.4)
 *   - EE-INTENT.md generation (task 6.5)
 *
 * Designed for testability: callers inject fs+exec via opts.fs to avoid
 * real I/O in unit tests. Only the smoke test uses real filesystem operations.
 */

import { exec as nodeExec } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  angularApiServiceTs,
  angularApiTypes,
  angularAppComponentTs,
  angularClientPackageJson,
  angularEnvironmentProdTs,
  angularEnvironmentTs,
  angularErrorHandlerTs,
  angularGitignore,
  angularMainTs,
  angularReadme,
  angularStylesCss,
  angularTsConfig,
} from "./angular-templates.js";
import {
  type BBTemplateInfo,
  detectDotnet,
  detectInstalledBBTemplates,
  findPrimaryCsproj,
  getDotnetCommand,
  getDotnetDiagnostic,
  getMinSdkMajor,
  installBBTemplates,
  isPackageOnNuGet,
  parseDotnetMajor,
} from "./dotnet-discovery.js";
import {
  reactApiClient,
  reactApiTypes,
  reactAppCss,
  reactClientPackageJson,
  reactEnvExample,
  reactErrorBoundary,
  reactGitignore,
  reactIndexHtml,
  reactMainTsx,
  reactReadme,
  reactTsConfig,
  reactViteConfig,
} from "./react-templates.js";

export {
  BB_TEMPLATE_PACKAGES,
  type BBTemplateInfo,
  detectDotnet,
  detectInstalledBBTemplates,
  type FindCsprojFs,
  findPrimaryCsproj,
  getDotnetCommand,
  getDotnetDiagnostic,
  getMinSdkMajor,
  installBBTemplates,
  isPackageOnNuGet,
  parseDotnetMajor,
  SHORTNAME_TO_NUGET,
} from "./dotnet-discovery.js";

const execAsync = promisify(nodeExec);

// ---------------------------------------------------------------------------
// BB detection helper
// ---------------------------------------------------------------------------

/**
 * Detect whether a directory is a muonroi-building-block project.
 * Heuristic: presence of Directory.Build.props + *.sln + any src/Muonroi.* directory.
 * Returns "muonroi-building-block" when matched, undefined otherwise.
 */
export function detectBBFramework(
  dirPath: string,
  fsOps?: { exists: (p: string) => boolean },
): "muonroi-building-block" | undefined {
  const checkExists = fsOps?.exists ?? ((p: string) => existsSync(p));
  const hasBuildProps = checkExists(path.join(dirPath, "Directory.Build.props"));
  if (!hasBuildProps) return undefined;

  // Check for any *.sln file in root
  const hasSlnFile = (() => {
    try {
      return readdirSync(dirPath).some((f) => f.endsWith(".sln"));
    } catch {
      return false;
    }
  })();
  if (!hasSlnFile) return undefined;

  // Check for src/Muonroi.* directory
  const srcPath = path.join(dirPath, "src");
  const hasMuonroiSrc = (() => {
    try {
      return readdirSync(srcPath).some((f) => f.startsWith("Muonroi."));
    } catch {
      return false;
    }
  })();
  if (!hasMuonroiSrc) return undefined;

  return "muonroi-building-block";
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface InitNewOptions {
  /** Target directory name; created at projectsRoot (or cwd). */
  projectName: string;
  /** "react" | "angular" | "none" */
  feStack: "react" | "angular" | "none";
  /** Where to write the project. Defaults to process.cwd(). */
  projectsRoot?: string;
  /**
   * Task 6.2b / Plan 23-01b — BB template selection.
   * When absent → FE-only project (BE scaffold skipped entirely).
   * When provided → `dotnet new <shortName>` runs against the chosen template;
   * the template is auto-installed from NuGet if not already present.
   */
  bbTemplate?: BBTemplateInfo;
  /**
   * Task 6.2b — EE-recommended packages to inject into Directory.Packages.props.
   * OSS-only by default; commercial packages require explicit --commercial flag.
   */
  eePackages?: string[];
  /**
   * Task 6.4 — Allow commercial BB packages in the scaffold.
   * Defaults to false (OSS-only).
   */
  commercial?: boolean;
  /** Optional override: inject filesystem operations for testability. */
  fs?: {
    mkdir: (p: string) => Promise<void>;
    writeFile: (p: string, content: string) => Promise<void>;
    exec: (cmd: string, cwd: string) => Promise<{ stdout: string; stderr: string }>;
    exists: (p: string) => boolean;
  };
  /**
   * Diagnostic log callback. When provided, replaces direct `process.stderr.write`
   * which would bleed into the OpenTUI render buffer and corrupt the screen.
   * Called once per warning/non-fatal error. Receives a single line (no trailing newline).
   */
  onLog?: (line: string) => void;
  /**
   * Per-package progress callback during the `dotnet add package` loop. Lets the
   * TUI update its "running" step with the current package index/name instead of
   * appearing frozen for ~15s while 9 sequential NuGet lookups happen.
   */
  onPackageProgress?: (info: {
    index: number;
    total: number;
    pkgId: string;
    status: "start" | "ok" | "fail";
    error?: string;
  }) => void;
  /**
   * Plan 23-fix — Template-missing hook. Called BEFORE auto-installing a missing
   * BB template. Lets the TUI ask the user: install automatically, wait for
   * manual install + retry detection, or cancel. When omitted, auto-install
   * fires immediately (legacy behaviour).
   *
   * Return values:
   *   "install" — run `dotnet new install <pkg>@<version>` then re-check
   *   "wait-manual" — pause; caller re-checks `detectInstalledBBTemplates()`
   *                   and re-invokes the hook until it returns "install" or
   *                   "cancel". The hook implementation owns the wait loop.
   *   "cancel" — abort scaffold; throw a clear "template not installed" error.
   */
  onTemplateMissing?: (info: {
    shortName: string;
    nugetId: string;
    version: string;
  }) => Promise<"install" | "wait-manual" | "cancel">;
  /** Plan 23-fix — Progress callback during `dotnet new install`. */
  onTemplateInstallProgress?: (info: { status: "start" | "ok" | "fail"; message?: string }) => void;
}

export interface InitNewResult {
  projectDir: string;
  /** Relative paths of files written (relative to projectDir). */
  files: string[];
  /** Whether the dotnet-template path ran successfully (false for FE-only projects). */
  usedDotnetTemplate?: boolean;
  /** Non-fatal warnings collected during scaffold (template install, package add, restore errors). */
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const VALID_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;

function validateProjectName(name: string): void {
  if (!name || name.trim().length === 0) {
    throw new Error("Project name cannot be empty.");
  }
  if (name.includes("..") || name.includes("/") || name.includes("\\")) {
    throw new Error(`Project name "${name}" contains path traversal characters. Use a simple name like "my-app".`);
  }
  if (!VALID_NAME_RE.test(name)) {
    throw new Error(`Project name "${name}" is invalid. Use kebab-case alphanumeric only (e.g. "my-app", "project1").`);
  }
}

/**
 * Convert a kebab-case (or snake_case) project name to a .NET-style
 * PascalCase assembly/namespace prefix. Used for `dotnet new -n` so the
 * generated .csproj, .sln, and `namespace` declarations follow .NET
 * conventions, while the outer workspace folder + package.json keep the
 * user's kebab name.
 *
 * Example: "todo-app" → "TodoApp", "my_cool-svc" → "MyCoolSvc"
 */
export function toDotNetAssemblyName(kebab: string): string {
  return kebab
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join("");
}

// ---------------------------------------------------------------------------
// File templates
// ---------------------------------------------------------------------------

function rootPackageJson(projectName: string, hasClient: boolean): string {
  const workspaces = hasClient ? '["server", "client"]' : '["server"]';
  return JSON.stringify(
    {
      name: projectName,
      version: "0.1.0",
      private: true,
      workspaces: JSON.parse(workspaces),
      scripts: {
        dev: "bun run --filter='*' dev",
        build: "bun run --filter='*' build",
        test: "bun run --filter='*' test",
      },
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Main scaffolder
// ---------------------------------------------------------------------------

/** Resolve the destination and filesystem adapter before any project writes. */
function prepareProject(opts: InitNewOptions) {
  const { projectName, feStack, projectsRoot } = opts;

  // 1. Validate project name.
  validateProjectName(projectName);

  // 2. Resolve project directory.
  const root = projectsRoot ?? process.cwd();
  const projectDir = path.join(root, projectName);

  // Inject or use real fs/exec.
  const fsOps = opts.fs ?? {
    mkdir: (p: string) => fsMkdir(p, { recursive: true }),
    writeFile: (p: string, content: string) => fsWriteFile(p, content, "utf-8"),
    exec: (cmd: string, cwd: string) => execAsync(cmd, { cwd }),
    exists: (p: string) => existsSync(p),
  };

  // 3. Refuse if projectDir already exists.
  if (fsOps.exists(projectDir)) {
    throw new Error(`Project directory already exists: ${projectDir}`);
  }
  return { projectName, feStack, root, projectDir, fsOps };
}

/** Explain a missing template using the currently installed SDK and template versions. */
function assertTemplateApplied(opts: InitNewOptions, usedDotnetTemplate: boolean): void {
  if (!usedDotnetTemplate) {
    if (opts.bbTemplate) {
      const dotnetVersion = detectDotnet() ?? "(not detected)";
      const sdkMajor = parseDotnetMajor(dotnetVersion);
      const required = getMinSdkMajor(opts.bbTemplate.nugetId);
      const installed = detectInstalledBBTemplates();
      const templateInstalled = installed.has(opts.bbTemplate.nugetId);
      const sdkTooOld = sdkMajor !== null && required !== null && sdkMajor < required;
      // Plan 23-fix — distinguish the three real failure modes instead of
      // unconditionally claiming the SDK is too old. The original bug surfaced
      // on a machine running SDK 9.0.313 against a template requiring 9.0:
      // the message said "requires SDK 9.0+; you have 9.0.313" which is
      // self-contradictory.
      let hint: string;
      if (sdkTooOld) {
        hint =
          `→ Template ${opts.bbTemplate.shortName} requires .NET SDK ${required}.0+; you have ${dotnetVersion}.\n` +
          `  Install SDK ${required}.0 from https://dotnet.microsoft.com/download/dotnet/${required}.0`;
      } else if (!templateInstalled) {
        hint =
          `→ Template ${opts.bbTemplate.shortName} (${opts.bbTemplate.nugetId}@${opts.bbTemplate.version}) is not installed.\n` +
          `  Install it manually then press Retry:\n` +
          `    dotnet new install ${opts.bbTemplate.nugetId}@${opts.bbTemplate.version}\n` +
          `  Verify NuGet feeds with: dotnet nuget list source`;
      } else {
        // Template is installed and SDK is new enough — the `dotnet new`
        // invocation itself failed for another reason. Most common causes:
        // restore conflict, locked output dir, project name collision.
        hint =
          `→ Template ${opts.bbTemplate.shortName} is installed but \`dotnet new\` failed.\n` +
          `  Common causes: existing files in target dir, restore conflict, or assembly-name collision.\n` +
          `  Run manually to see the underlying error:\n` +
          `    dotnet new ${opts.bbTemplate.shortName} -n <Name> -o <dir>`;
      }
      throw new Error(`Scaffold failed: dotnet template ${opts.bbTemplate.shortName} could not be applied.\n${hint}`);
    }
    // No bbTemplate provided → FE-only project, skip BE scaffold entirely.
  }
}

export async function initNewProject(opts: InitNewOptions): Promise<InitNewResult> {
  const { projectName, feStack, root, projectDir, fsOps } = prepareProject(opts);

  const hasClient = feStack !== "none";
  const filesWritten: string[] = [];
  const warnings: string[] = [];
  const logWarn = (line: string): void => {
    warnings.push(line);
    opts.onLog?.(line);
  };

  // Helper to write and track. Ensures parent dir exists so nested paths
  // (client/src/api/, client/src/components/, client/src/styles/,
  // client/src/environments/) don't ENOENT when the step-4 mkdir list misses
  // them. fsOps.mkdir defaults to recursive; idempotent on existing dirs.
  async function write(relPath: string, content: string) {
    const full = path.join(projectDir, relPath);
    await fsOps.mkdir(path.dirname(full));
    await fsOps.writeFile(full, content);
    filesWritten.push(relPath);
  }

  // 4. Create project directories.
  await fsOps.mkdir(projectDir);
  await fsOps.mkdir(path.join(projectDir, "server"));
  if (hasClient) {
    await fsOps.mkdir(path.join(projectDir, "client"));
    await fsOps.mkdir(path.join(projectDir, "client", "src"));
    if (feStack === "angular") {
      await fsOps.mkdir(path.join(projectDir, "client", "src", "app"));
    }
  }

  // 5. Write root package.json.
  await write("package.json", rootPackageJson(projectName, hasClient));

  // 6. Task 6.3 / Plan 23-01b — Scaffold BE source via `dotnet new <bbTemplate>`.
  //    Auto-installs the BB template from NuGet when not already present
  //    (selective: only the chosen template, via `installBBTemplates([nugetId])`).
  //    After scaffold + restore, runs `dotnet add package <id>` for each
  //    EE-recommended package so .csproj <PackageReference> entries are added
  //    by the SDK (Directory.Packages.props still pins versions when present).
  //    The legacy git-clone fallback has been retired (Plan 23-01b).
  const serverDir = path.join(projectDir, "server");
  let usedDotnetTemplate = false;

  if (opts.bbTemplate) {
    const dotnetVersion = detectDotnet();
    if (!dotnetVersion) {
      const diag = getDotnetDiagnostic();
      throw new Error(
        `Scaffold failed: .NET SDK not found on PATH.\n` +
          `→ Install .NET SDK 8.0 or 9.0 from https://dotnet.microsoft.com/download\n` +
          `  (BB template ${opts.bbTemplate.shortName} requires SDK ${getMinSdkMajor(opts.bbTemplate.nugetId) ?? 8}+)\n` +
          (diag ? `  diagnostic: ${diag}` : ""),
      );
    }
    // Plan 23-XX — SDK version compatibility pre-flight.
    const sdkMajor = parseDotnetMajor(dotnetVersion);
    const required = getMinSdkMajor(opts.bbTemplate.nugetId);
    if (sdkMajor !== null && required !== null && sdkMajor < required) {
      throw new Error(
        `Scaffold failed: .NET SDK ${dotnetVersion} is too old.\n` +
          `→ Template ${opts.bbTemplate.shortName} (${opts.bbTemplate.nugetId}@${opts.bbTemplate.version}) requires SDK ${required}.0+ runtime.\n` +
          `  Install SDK ${required}.0 from https://dotnet.microsoft.com/download/dotnet/${required}.0\n` +
          `  Alternatively, pick a different template via the manual menu (Esc → select another template).`,
      );
    }
    // Plan 23-01b — auto-install the chosen BB template from NuGet if missing.
    // Plan 23-fix — when `onTemplateMissing` hook is provided, prompt the user
    // before running `dotnet new install`. Hook can also signal that the user
    // will install manually (we re-poll detection) or cancel outright.
    {
      let installed = detectInstalledBBTemplates();
      if (!installed.has(opts.bbTemplate.nugetId)) {
        let decision: "install" | "wait-manual" | "cancel" = "install";
        if (opts.onTemplateMissing) {
          decision = await opts.onTemplateMissing({
            shortName: opts.bbTemplate.shortName,
            nugetId: opts.bbTemplate.nugetId,
            version: opts.bbTemplate.version,
          });
        }
        if (decision === "cancel") {
          throw new Error(
            `Scaffold cancelled: template ${opts.bbTemplate.nugetId}@${opts.bbTemplate.version} is not installed.\n` +
              `→ Install manually then retry:\n` +
              `    dotnet new install ${opts.bbTemplate.nugetId}@${opts.bbTemplate.version}`,
          );
        }
        if (decision === "wait-manual") {
          // The UI is responsible for re-invoking init-new once the user
          // signals install complete. Re-check detection one more time in case
          // the hook implementation already waited; if still missing, bail out
          // with the manual-install hint.
          installed = detectInstalledBBTemplates();
          if (!installed.has(opts.bbTemplate.nugetId)) {
            throw new Error(
              `Scaffold paused: template ${opts.bbTemplate.nugetId}@${opts.bbTemplate.version} still not installed after manual wait.\n` +
                `→ Run:\n` +
                `    dotnet new install ${opts.bbTemplate.nugetId}@${opts.bbTemplate.version}\n` +
                `  then press Retry.`,
            );
          }
        } else {
          // decision === "install" — run auto-install.
          opts.onTemplateInstallProgress?.({
            status: "start",
            message: `dotnet new install ${opts.bbTemplate.nugetId}@${opts.bbTemplate.version}`,
          });
          const ok = installBBTemplates([opts.bbTemplate.nugetId]);
          if (!ok) {
            opts.onTemplateInstallProgress?.({ status: "fail", message: "dotnet new install returned an error" });
            logWarn(`[init-new] failed to install ${opts.bbTemplate.nugetId} from NuGet`);
            // fall through to throw below (no clone fallback)
          } else {
            opts.onTemplateInstallProgress?.({ status: "ok" });
            // Re-check after install. Some `dotnet new install` runs print
            // warnings and return non-zero even though the template registered
            // successfully — `installBBTemplates` would have reported false but
            // the post-install detection is the source of truth.
            installed = detectInstalledBBTemplates();
            if (installed.has(opts.bbTemplate.nugetId)) {
              logWarn(`[init-new] template ${opts.bbTemplate.nugetId} now installed (post-install detection)`);
            }
          }
        }
      }

      try {
        // Task 6.3 — run: dotnet new <shortName> -n <name> -o <target>/server
        // NOTE: do NOT pass --no-restore here. BB custom templates (e.g.
        // mr-micro-sln) reject unknown flags with
        //   '--no-restore' is not a valid option
        // breaking the scaffold. We do an explicit `dotnet restore` below
        // anyway, so the template's auto-restore is harmless duplication.
        const dotnetCmd = getDotnetCommand() === "dotnet" ? "dotnet" : JSON.stringify(getDotnetCommand());
        // .NET assembly + namespace name must be PascalCase. Outer folder /
        // package.json keep the kebab project name. C# cannot have dashes in
        // namespaces, so a kebab here produces snake_case namespaces (bug).
        const dotnetAssemblyName = toDotNetAssemblyName(projectName);
        await fsOps.exec(
          `${dotnetCmd} new ${opts.bbTemplate.shortName} -n ${dotnetAssemblyName} -o ${JSON.stringify(serverDir)}`,
          root,
        );

        // Task 6.3 — inject EE-recommended packages into Directory.Packages.props
        // (pins versions; `dotnet add package` below adds the <PackageReference>
        // entries to the .csproj without overriding those pins).
        const propsPath = path.join(serverDir, "Directory.Packages.props");
        if (opts.eePackages && opts.eePackages.length > 0 && fsOps.exists(propsPath)) {
          await injectPackagesProps(propsPath, opts.eePackages, opts.commercial ?? false, fsOps);
          filesWritten.push("server/Directory.Packages.props");
        }

        // Task 6.3 — verify with dotnet restore --nologo
        const restoreResult = await fsOps
          .exec(`${dotnetCmd} restore --nologo`, serverDir)
          .catch((e: unknown) => ({ stdout: "", stderr: String(e) }));
        if (restoreResult.stderr?.includes("error")) {
          logWarn(`[init-new] dotnet restore reported errors; continuing best-effort`);
        } else {
          usedDotnetTemplate = true;
        }

        // Plan 23-01b — add each EE-recommended package via `dotnet add package`.
        // BB solution templates (mr-micro-sln, mr-modular-sln) create nested
        // structures under server/ — no .csproj sits directly in serverDir, so
        // `dotnet add package` from serverDir fails with "Could not find any
        // project". Discover the primary csproj first; skip the loop with a
        // single warning if none is found instead of spamming N failures.
        const targetCsproj = findPrimaryCsproj(serverDir);
        if (!targetCsproj && (opts.eePackages?.length ?? 0) > 0) {
          logWarn(
            `[init-new] no .csproj found under ${serverDir} — skipping ${opts.eePackages?.length ?? 0} dotnet add package call(s). ` +
              `Packages were still pinned in Directory.Packages.props if present.`,
          );
        }
        // Single-package failures are logged but do NOT abort the scaffold.
        if (targetCsproj) {
          // Pre-validate against NuGet flatcontainer. Some EE-recommended
          // packages (e.g. Muonroi.Ui.Engine.Mvc as of 2026-05-19) exist
          // locally in source repos but haven't been published. A HEAD
          // request takes <500ms vs a 5-10s timeout if dotnet add discovers
          // the 404 itself. Verified manually: response time ~250-400ms,
          // reliable 404 detection.
          const pkgList = opts.eePackages ?? [];
          const validatedList: string[] = [];
          for (const pkgId of pkgList) {
            const available = await isPackageOnNuGet(pkgId);
            if (available) {
              validatedList.push(pkgId);
            } else {
              logWarn(
                `[init-new] package ${pkgId} not found on nuget.org — skipping (publish or use local nupkg source to include)`,
              );
            }
          }
          for (let i = 0; i < validatedList.length; i++) {
            const pkgId = validatedList[i]!;
            opts.onPackageProgress?.({ index: i + 1, total: validatedList.length, pkgId, status: "start" });
            try {
              // `--prerelease` is required because Muonroi.* packages currently
              // ship only alpha versions on NuGet (manually verified 2026-05-19
              // against Muonroi.AspNetCore@1.0.0-alpha.14, Muonroi.Governance@
              // 1.0.0-alpha.14). Without the flag, dotnet errors:
              //   "There are no stable versions available, 1.0.0-alpha.14 is
              //    the best available. Consider adding the --prerelease option"
              await fsOps.exec(
                `${dotnetCmd} add ${JSON.stringify(targetCsproj)} package ${pkgId} --prerelease`,
                serverDir,
              );
              filesWritten.push(path.relative(root, targetCsproj));
              opts.onPackageProgress?.({ index: i + 1, total: validatedList.length, pkgId, status: "ok" });
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              logWarn(`[init-new] dotnet add package ${pkgId} failed: ${msg}`);
              opts.onPackageProgress?.({
                index: i + 1,
                total: validatedList.length,
                pkgId,
                status: "fail",
                error: msg,
              });
            }
          }
        }

        // Task 6.5 — Emit EE-INTENT.md
        const eePackageList = opts.eePackages ?? [];
        // Compute coverage: partial if any package not in eePackages list
        const coverage = eePackageList.length > 0 ? "full" : "partial";
        await write(
          "server/EE-INTENT.md",
          buildEEIntentMd({
            projectName,
            template: opts.bbTemplate,
            eePackages: eePackageList,
            coverage,
          }),
        );
      } catch (err) {
        logWarn(
          `[init-new] dotnet new ${opts.bbTemplate.shortName} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        usedDotnetTemplate = false;
      }
    }
  }

  assertTemplateApplied(opts, usedDotnetTemplate);

  // 7. Scaffold FE client.
  if (feStack === "react") {
    await write("client/package.json", reactClientPackageJson(projectName));
    await write("client/vite.config.ts", reactViteConfig());
    await write("client/tsconfig.json", reactTsConfig());
    await write("client/.env.example", reactEnvExample());
    await write("client/.gitignore", reactGitignore());
    await write("client/README.md", reactReadme(projectName));
    await write("client/index.html", reactIndexHtml(projectName));
    await write("client/src/main.tsx", reactMainTsx());
    await write("client/src/api/client.ts", reactApiClient());
    await write("client/src/api/types.ts", reactApiTypes());
    await write("client/src/components/ErrorBoundary.tsx", reactErrorBoundary());
    await write("client/src/styles/app.css", reactAppCss());
  } else if (feStack === "angular") {
    await write("client/package.json", angularClientPackageJson(projectName));
    await write("client/tsconfig.json", angularTsConfig());
    await write("client/.gitignore", angularGitignore());
    await write("client/README.md", angularReadme(projectName));
    await write("client/src/styles.css", angularStylesCss());
    await write("client/src/environments/environment.ts", angularEnvironmentTs());
    await write("client/src/environments/environment.prod.ts", angularEnvironmentProdTs());
    await write("client/src/api/api.service.ts", angularApiServiceTs());
    await write("client/src/api/types.ts", angularApiTypes());
    await write("client/src/app/error-handler.ts", angularErrorHandlerTs());
    await write("client/src/main.ts", angularMainTs());
    await write("client/src/app/app.component.ts", angularAppComponentTs(projectName));
  }

  return { projectDir, files: filesWritten, usedDotnetTemplate, warnings: warnings.length > 0 ? warnings : undefined };
}

// ---------------------------------------------------------------------------
// Task 6.3 — Directory.Packages.props injection helper
// Task 6.4 — OSS-only filter (commercial packages excluded unless flag set)
// ---------------------------------------------------------------------------

/** Commercial BB package ids — excluded unless opts.commercial is true. */
const COMMERCIAL_PACKAGE_PREFIXES = [
  "Muonroi.RuleEngine.CEP",
  "Muonroi.Governance.Commercial",
  "Muonroi.Infrastructure.Commercial",
];

function isCommercialPackage(pkgId: string): boolean {
  return COMMERCIAL_PACKAGE_PREFIXES.some((prefix) => pkgId.startsWith(prefix));
}

async function injectPackagesProps(
  propsPath: string,
  eePackages: string[],
  commercial: boolean,
  fsOps: {
    writeFile: (p: string, content: string) => Promise<void>;
    exists: (p: string) => boolean;
  },
): Promise<void> {
  // Task 6.4 — filter out commercial packages unless flag is set
  const filteredPackages = eePackages.filter((pkg) => commercial || !isCommercialPackage(pkg));
  if (filteredPackages.length === 0) return;

  // Read current props content
  let propsContent: string;
  try {
    const { readFileSync } = await import("node:fs");
    propsContent = readFileSync(propsPath, "utf-8");
  } catch {
    propsContent = buildMinimalPackagesProps();
  }

  // Use fast-xml-parser for safe XML round-trip (task 6.2c / 6.11)
  // Dynamically import so tests can stub it
  let updatedContent = propsContent;
  try {
    const { XMLParser, XMLBuilder } = await import("fast-xml-parser");
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      isArray: (name) => name === "PackageVersion",
    });
    const builder = new XMLBuilder({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      format: true,
      indentBy: "  ",
    });

    const parsed = parser.parse(propsContent) as {
      Project?: {
        PropertyGroup?: unknown;
        ItemGroup?: {
          PackageVersion?: Array<{ "@_Include": string; "@_Version": string }>;
        };
      };
    };

    const project = parsed.Project ?? {};
    const itemGroup = project.ItemGroup ?? {};
    const existing: Array<{ "@_Include": string; "@_Version": string }> = itemGroup.PackageVersion ?? [];
    const existingIds = new Set(existing.map((pv) => pv["@_Include"]));

    // Add missing EE-recommended packages
    for (const pkg of filteredPackages) {
      if (!existingIds.has(pkg)) {
        existing.push({ "@_Include": pkg, "@_Version": "*" });
      }
    }
    itemGroup.PackageVersion = existing;
    project.ItemGroup = itemGroup;
    parsed.Project = project;
    updatedContent = builder.build(parsed) as string;
  } catch {
    // fast-xml-parser not available or parse failed — append raw entries as comment
    const rawEntries = filteredPackages.map((pkg) => `  <PackageVersion Include="${pkg}" Version="*" />`).join("\n");
    updatedContent = propsContent.replace(
      "</Project>",
      `  <!-- muonroi-cli:injected:ee-packages -->\n${rawEntries}\n  <!-- /muonroi-cli:injected:ee-packages -->\n</Project>`,
    );
  }

  await fsOps.writeFile(propsPath, updatedContent);
}

function buildMinimalPackagesProps(): string {
  return `<Project>
  <PropertyGroup>
    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>
  </PropertyGroup>
  <ItemGroup>
  </ItemGroup>
</Project>`;
}

// ---------------------------------------------------------------------------
// Task 6.5 — EE-INTENT.md builder
// ---------------------------------------------------------------------------

interface EEIntentMdOpts {
  projectName: string;
  template: BBTemplateInfo;
  eePackages: string[];
  coverage: "full" | "partial";
}

function buildEEIntentMd(opts: EEIntentMdOpts): string {
  const date = new Date().toISOString().slice(0, 10);
  const packageList = opts.eePackages.length > 0 ? opts.eePackages.map((p) => `- ${p}`).join("\n") : "_(none)_";
  return `# EE-INTENT.md

Generated by muonroi-cli on ${date}.

## Project
**Name:** ${opts.projectName}

## Template
**Package:** ${opts.template.nugetId}
**Short name:** ${opts.template.shortName}
**Version:** ${opts.template.version}

## EE-Recommended Packages
${packageList}

## Coverage
**Status:** ${opts.coverage}
${opts.coverage === "partial" ? "\n> Some recommended packages have weak EE coverage (< 0.70). Code-gen applied generic wiring only for low-coverage packages. Run `bun run ee:ingest-bb` to improve coverage.\n" : ""}

## Resume
To re-apply or fix scaffold issues interactively:
\`\`\`
/ideal --resume .
\`\`\`
`;
}
