/**
 * EE auth token loader — reads ~/.experience/config.json at startup.
 *
 * EE-07: auth token from config; 401 triggers refreshAuthToken() + retry-once.
 */
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "../utils/logger.js";
import { redactor } from "../utils/redactor.js";

export interface ExperienceConfig {
  authToken?: string;
  embeddingModelVersion?: string;
  serverBaseUrl?: string;
  serverAuthToken?: string;
  serverReadAuthToken?: string;
  serverTimeoutMs?: number;
  server?: { port?: number; authToken?: string; readAuthToken?: string };
}

function configPath(homeOverride?: string): string {
  const base = homeOverride ?? os.homedir();
  const normalizedBase = base.replace(/\\/g, "/");
  return path.join(normalizedBase, ".experience", "config.json").replace(/\\/g, "/");
}

export function relativizePath(p: string): string {
  if (!p) return p;
  let normalized = p.replace(/\\/g, "/");
  const home = os.homedir().replace(/\\/g, "/");
  const normalizedHome = home.endsWith("/") ? home.slice(0, -1) : home;
  if (normalized === normalizedHome || normalized.startsWith(normalizedHome + "/")) {
    normalized = "~" + normalized.slice(normalizedHome.length);
  }
  return normalized;
}

let _readToken: string | null = null;
let _token: string | null = null;
let _embeddingModelVersion: string | null = null;
let _serverBaseUrl: string | null = null;
let _serverTimeoutMs: number | null = null;

type EEAccess = "full" | "read";

export async function loadEEAuthToken(opts: { home?: string; access?: EEAccess } = {}): Promise<string | null> {
  let cfg: ExperienceConfig = {};
  try {
    const txt = await fs.readFile(configPath(opts.home), "utf8");
    cfg = JSON.parse(txt) ?? {};
  } catch (err) {
    // JSON parse errors can quote plaintext secrets from the config.
    logger.file("debug", "ee", "EE config unavailable, clearing cached credentials", {
      error: err instanceof SyntaxError ? "Invalid JSON" : (err as Error).message,
    });
  }
  _token = cfg.serverAuthToken?.trim() || cfg.server?.authToken?.trim() || cfg.authToken?.trim() || null;
  _readToken = cfg.serverReadAuthToken?.trim() || cfg.server?.readAuthToken?.trim() || null;
  if (_token) redactor.enrollSecret(_token);
  if (_readToken) redactor.enrollSecret(_readToken);
  _embeddingModelVersion = cfg.embeddingModelVersion ?? null;
  _serverBaseUrl = cfg.serverBaseUrl || null;
  _serverTimeoutMs = cfg.serverTimeoutMs && cfg.serverTimeoutMs > 0 ? cfg.serverTimeoutMs : null;
  return getCachedAuthToken(opts.access);
}

export async function refreshAuthToken(opts: { home?: string } = {}): Promise<string | null> {
  return await loadEEAuthToken(opts);
}

/**
 * Merge a partial config into ~/.experience/config.json (creating the file +
 * directory if absent), preserving any fields the EE installer or the user
 * already wrote. Used by the first-run EE setup step. Throws on write failure so
 * the caller can surface it (never silently swallow — the user asked to set this up).
 */
export async function writeExperienceConfig(
  patch: Partial<ExperienceConfig>,
  opts: { home?: string } = {},
): Promise<void> {
  const p = configPath(opts.home);
  let existing: ExperienceConfig = {};
  try {
    existing = JSON.parse(await fs.readFile(p, "utf8")) as ExperienceConfig;
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    logger.file(missing ? "debug" : "error", "ee", "Reading EE settings before update", {
      error: err instanceof SyntaxError ? "Invalid JSON" : (err as Error).message,
    });
    if (!missing) throw new Error("Cannot read existing EE settings. Refusing to overwrite credentials.");
  }
  if (patch.serverBaseUrl !== undefined) {
    const oldBase = existing.serverBaseUrl || "http://localhost:8082";
    const newBase = patch.serverBaseUrl || "http://localhost:8082";
    if (!URL.canParse(oldBase) || new URL(oldBase).origin !== new URL(newBase).origin) {
      // Only credentials provided explicitly for the new server may follow this update.
      delete existing.authToken;
      delete existing.serverAuthToken;
      delete existing.serverReadAuthToken;
      if (existing.server) {
        delete existing.server.authToken;
        delete existing.server.readAuthToken;
      }
    }
  }
  const merged = { ...existing, ...patch };
  await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  // This file holds `serverAuthToken` (and `server.authToken`) in PLAINTEXT — it
  // is a credential at rest, so it must not be world-readable. The directory was
  // already created 0o700, but the FILE was written with no mode and landed at
  // the umask default (0644 on POSIX): readable by every other local user, and
  // carried verbatim into any backup of $HOME.
  await fs.writeFile(p, `${JSON.stringify(merged, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  // `mode` on writeFile applies ONLY when the file is created. A config.json that
  // the EE installer or an older build already left at 0644 would otherwise stay
  // at 0644 forever, so tighten it on every write rather than only at create.
  //
  // Best-effort by design: the write above is the operation the caller asked for
  // and has already succeeded, so a chmod failure (a Windows filesystem that does
  // not model POSIX bits, an exotic mount) must not turn a successful setup into
  // a thrown error. It is logged, never swallowed — an unenforced permission on a
  // token file is exactly what the operator needs to hear about.
  try {
    await fs.chmod(p, 0o600);
  } catch (err) {
    console.error(
      `[ee/auth] writeExperienceConfig could not restrict ${p} to 0600 — the EE auth token may be readable by other local users: ${(err as Error)?.message}`,
    );
  }
}

/** Where the EE config lives, for display in setup/status output. */
export function getExperienceConfigPath(opts: { home?: string } = {}): string {
  return configPath(opts.home);
}

/**
 * Best-effort reachability probe against an EE server's /health.
 *
 * Returns a reason on failure rather than a bare boolean: "saved but not
 * reachable" and "saved, server says 401" are different problems for the user
 * to act on, and collapsing them to `false` hides which one they have.
 * Never throws — a probe is diagnostics, and must not fail a config write that
 * already succeeded.
 */
export async function probeEEHealth(
  baseUrl: string,
  token?: string,
  opts: { timeoutMs?: number; quiet?: boolean } = {},
): Promise<{ ok: boolean; detail: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 4000);
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: ac.signal,
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    if (res.ok) return { ok: true, detail: `HTTP ${res.status}` };
    return {
      ok: false,
      detail:
        res.status === 401 || res.status === 403
          ? `HTTP ${res.status} — the server rejected this auth token`
          : `HTTP ${res.status}`,
    };
  } catch (err) {
    const message = (err as Error)?.name === "AbortError" ? "timed out" : ((err as Error)?.message ?? String(err));
    // `quiet` suppresses the log for probes where "not running" is the expected
    // common case (e.g. the boot-time local-brain detection) — a failure there
    // is an answer, not an error worth printing over the TUI.
    if (!opts.quiet) console.error(`[ee/auth] /health probe failed for ${baseUrl}: ${message}`);
    return { ok: false, detail: message };
  } finally {
    clearTimeout(timer);
  }
}

// An endpoint override selects a destination, never credentials for another origin.
export function getCachedAuthToken(access: EEAccess = "full", baseUrl = getCachedServerBaseUrl()): string | null {
  const configured = _serverBaseUrl ?? "http://localhost:8082";
  const target = baseUrl ?? "http://localhost:8082";
  if (!URL.canParse(configured) || !URL.canParse(target)) return null;
  const url = new URL(target);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== new URL(configured).origin) return null;
  return access === "read" ? (_readToken ?? _token) : _token;
}

export function getEmbeddingModelVersion(): string {
  return _embeddingModelVersion ?? "nomic-embed-text-v1.5";
}

export function getCachedServerBaseUrl(): string | null {
  // Test/CI override — lets harness specs point EE traffic at an unreachable
  // stub URL without writing ~/.experience/config.json. Validated as a URL
  // before being returned so a bad env value falls through to the cached
  // config value instead of breaking fetch calls downstream.
  const envOverride = process.env.MUONROI_EE_BASE_URL;
  if (envOverride !== undefined && envOverride !== "") {
    try {
      // Throws on malformed URLs; falls through to _serverBaseUrl on error.
      const parsed = new URL(envOverride);
      return parsed.toString().replace(/\/$/, "");
    } catch {
      // Invalid override — ignore and use cached config value.
    }
  }
  return _serverBaseUrl;
}

export function getCachedServerTimeoutMs(): number | null {
  return _serverTimeoutMs;
}
