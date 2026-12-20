/**
 * Read and write the two settings files: `~/.muonroi-cli/user-settings.json` and
 * `<cwd>/.muonroi-cli/settings.json`. Reads never throw (missing or unreadable -> `{}`, logged);
 * saves are read-modify-write with save-time merges, refuse to overwrite a file they could not
 * parse, and replace the file atomically. Also keeps `.muonroi-cli/` gitignored in a repo.
 */
import * as fs from "fs";
import * as path from "path";
import { normalizeModelId } from "../models/registry.js";
import { logger } from "./logger.js";
import { muonroiHome } from "./muonroi-home.js";
import { mergeLspSettings } from "./settings-lsp.js";
import type { ProjectSettings, UserSettings } from "./settings-types.js";
import { normalizeShellSettings } from "./shell";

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
