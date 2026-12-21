/** Inspect workspace files and package manager metadata for recipe selection. */

import * as fs from "fs";
import * as path from "path";
import { logger } from "../utils/logger.js";
import type { VerifyAppKind } from "./recipes.js";

export interface PackageJsonLike {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  /**
   * npm / yarn / bun workspace globs. Present means the root package's own
   * scripts are the workspace-wide entry point, so its members must not each
   * become a separate component — see `findNodePackageRoots`.
   */
  workspaces?: string[] | { packages?: string[] };
}

export function fileExists(cwd: string, file: string): boolean {
  return fs.existsSync(path.join(cwd, file));
}

export function readTextFile(cwd: string, file: string): string | null {
  // Discovery probes optional markers for several ecosystems in the same directory.
  if (!fileExists(cwd, file)) return null;
  try {
    return fs.readFileSync(path.join(cwd, file), "utf8");
  } catch (err) {
    logger.debug("orchestrator", "[recipe-workspace] read project file failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function readPackageJson(cwd: string): PackageJsonLike | null {
  const raw = readTextFile(cwd, "package.json");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PackageJsonLike;
  } catch (err) {
    logger.debug("orchestrator", "[recipe-workspace] parse package metadata failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** JS lockfiles, highest precedence first. */
const NODE_LOCKFILES: ReadonlyArray<readonly [string, string]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

/** Python lockfiles, which name a dependency manager rather than a JS runner. */
const PYTHON_LOCKFILES: ReadonlyArray<readonly [string, string]> = [
  ["uv.lock", "uv"],
  ["poetry.lock", "poetry"],
  ["Pipfile.lock", "pipenv"],
];

/**
 * The package manager declared by a lockfile in `cwd` ITSELF.
 *
 * Deliberately root-only. Its two production callers ask a root question —
 * `ensureBootstrapCommands` (src/verify/entrypoint.ts) decides whether the
 * sandbox needs a `bun` install, and `detectPythonRecipe` below decides whether
 * the ROOT install line is `uv sync` / `poetry install`. Walking here would make
 * a `backend/uv.lock` produce a root-relative `uv sync`, which fails on a repo
 * with no root Python project. Per-package resolution is
 * {@link detectPackageManagerFor}.
 */
export function detectPackageManager(cwd: string): string | null {
  for (const [file, manager] of [...NODE_LOCKFILES, ...PYTHON_LOCKFILES]) {
    if (fileExists(cwd, file)) return manager;
  }
  return null;
}

/**
 * The package manager for the Node package at `<root>/<dir>`: its OWN lockfile
 * first, then the root's.
 *
 * Root-only resolution is why qa-platform never got an install command for its
 * front end at all — measured on the real tree at ea529904,
 * `detectPackageManager("D:/sources/CompanyLibs/qa-platform")` returns null
 * because the only lockfile is `frontend/package-lock.json`, and
 * `detectNodeRecipe` emits no install command when the manager is null. The
 * root fallback covers the opposite layout: a monorepo with ONE lockfile at the
 * top and no lockfile beside each member.
 */
export function detectPackageManagerFor(root: string, dir: string): string | null {
  const here = path.join(root, dir);
  for (const [file, manager] of NODE_LOCKFILES) {
    if (fileExists(here, file)) return manager;
  }
  if (!dir) return null;
  for (const [file, manager] of NODE_LOCKFILES) {
    if (fileExists(root, file)) return manager;
  }
  return null;
}

export function dedupe(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.map((v) => v?.trim()).filter((v): v is string => Boolean(v)))];
}

export function parseHostPort(mapping: string): string | null {
  const match = mapping.trim().match(/^(\d+):(\d+)$/);
  return match ? match[1] : null;
}

export function inferPortFromCommand(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const flagMatch = command.match(/(?:--port|-p)\s+(\d{2,5})/);
  if (flagMatch) return flagMatch[1];
  const envMatch = command.match(/\bPORT=(\d{2,5})\b/);
  if (envMatch) return envMatch[1];
  return undefined;
}

export function parseTargetNames(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.match(/^([A-Za-z0-9_.-]+):(?:\s|$)/)?.[1])
    .filter((target): target is string => Boolean(target));
}

export function normalizeVerifyAppKind(value: string): VerifyAppKind {
  return (
    [
      "nextjs",
      "vite",
      "astro",
      "sveltekit",
      "remix",
      "cra",
      "node",
      "django",
      "python",
      "go",
      "rust",
      "maven",
      "gradle",
      "dotnet",
      "make",
      "unknown",
    ] as const
  ).includes(value as VerifyAppKind)
    ? (value as VerifyAppKind)
    : "unknown";
}

export function pickPackageScript(
  packageManager: string | null,
  scripts: Record<string, string>,
  body: string,
): string {
  const entry = Object.entries(scripts).find(([, scriptBody]) => scriptBody === body)?.[0];
  if (!entry) return body;
  const runner =
    packageManager === "pnpm"
      ? "pnpm"
      : packageManager === "bun"
        ? "bun"
        : packageManager === "yarn"
          ? "yarn"
          : "npm run";
  return runner === "yarn" ? `yarn ${entry}` : runner === "bun" ? `bun run ${entry}` : `${runner} ${entry}`;
}
