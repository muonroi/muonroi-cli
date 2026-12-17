/**
 * src/providers/auth/token-store.ts
 *
 * Persistent store for provider OAuth tokens.
 * Storage: ~/.muonroi-cli/auth/<provider>.json, mode 0600 (JSON-serialized
 *          OAuthTokens). The OS keychain (keytar) has been removed.
 *
 * All token fields are enrolled in the redactor immediately after load.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { logger } from "../../utils/logger.js";
import { muonroiHome } from "../../utils/muonroi-home.js";
import { redactor } from "../../utils/redactor.js";
import type { OAuthTokens } from "./types.js";

/**
 * Directory holding `<provider>.json` token files.
 *
 * Two overrides, deliberately nested rather than parallel:
 *
 * - `MUONROI_AUTH_DIR` names this directory exactly and is the MORE SPECIFIC of
 *   the two, so it wins outright. Tests use it because `vi.spyOn(os, "homedir")`
 *   cannot patch a non-configurable ESM export (see
 *   `__tests__/token-store.test.ts:14-15`), and a caller that has aimed the auth
 *   dir somewhere on purpose must not have it overridden by a broader setting.
 * - `MUONROI_CLI_HOME` moves the whole muonroi home, and this now sits under it.
 *   Previously it did not: with `MUONROI_AUTH_DIR` unset, `saveTokens` joined
 *   `os.homedir()` itself and wrote next to the user's genuine OAuth tokens in
 *   the real `~/.muonroi-cli/auth/` even when the suite had pinned the home
 *   elsewhere. A specific override beating a general one is sound; silently
 *   ignoring the general one is not.
 */
function fallbackDir(): string {
  return process.env.MUONROI_AUTH_DIR ?? path.join(muonroiHome(), "auth");
}

function fallbackPath(provider: string): string {
  return path.join(fallbackDir(), `${provider}.json`);
}

// ---------------------------------------------------------------------------
// Redactor helper
// ---------------------------------------------------------------------------

/**
 * Enroll all token secrets so they are scrubbed from logs.
 */
export function enrollTokensInRedactor(tokens: OAuthTokens): void {
  redactor.enrollSecret(tokens.accessToken);
  redactor.enrollSecret(tokens.refreshToken);
  if (tokens.idToken) redactor.enrollSecret(tokens.idToken);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Persist OAuth tokens for a provider to ~/.muonroi-cli/auth/<provider>.json
 * (mode 0600).
 */
export async function saveTokens(provider: string, tokens: OAuthTokens): Promise<void> {
  enrollTokensInRedactor(tokens);
  const json = JSON.stringify(tokens);
  await mkdir(fallbackDir(), { recursive: true });
  // Atomic: write a sibling temp file, then rename over the target. A plain
  // writeFile truncates first, so a concurrent reader (a parent refreshing while
  // a detached child starts) could see an empty / half-written file.
  const target = fallbackPath(provider);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, json, { mode: 0o600, encoding: "utf8" });
    // Windows can refuse a rename onto a target another writer is replacing at
    // that instant (EPERM/EBUSY/EACCES); the contention is momentary, so retry.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, target);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= 8 || !(code === "EPERM" || code === "EBUSY" || code === "EACCES")) throw err;
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
      }
    }
  } catch (err) {
    await unlink(tmp).catch((cleanupErr: unknown) => {
      // The temp file may never have been created; the original error is the one that matters.
      logger.debug("storage", "OAuth token temp cleanup failed", {
        provider,
        error: (cleanupErr as NodeJS.ErrnoException)?.code ?? String(cleanupErr),
      });
    });
    throw err;
  }
}

/**
 * Load OAuth tokens for a provider from the 0600 file store.
 * Returns null if no tokens are stored. Enrolled in redactor on load.
 */
export async function loadTokens(provider: string): Promise<OAuthTokens | null> {
  try {
    const raw = await readFile(fallbackPath(provider), "utf8");
    const tokens = JSON.parse(raw) as OAuthTokens;
    enrollTokensInRedactor(tokens);
    return tokens;
  } catch (err) {
    // Missing file is the normal "not logged in" case — no log, it would fire on
    // every key lookup. Anything else (locked, permissions, half-written JSON)
    // is logged. Logs the errno code or the error NAME only: a JSON parse
    // message can echo token text from the file.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      logger.debug("storage", "OAuth token load failed — treating as not stored", {
        provider,
        error: code ?? (err instanceof Error ? err.name : typeof err),
      });
    }
    return null;
  }
}

export type TokenFileState = "absent" | "present" | "unreadable";

/**
 * Whether a token file exists for `provider`, WITHOUT reading its contents.
 * Only ENOENT means "absent". Any other failure (EBUSY/EACCES/ENOTDIR…) is
 * "unreadable": the file may well exist, so callers deciding "is there a
 * subscription login?" must not read it as "no". A half-written or corrupt
 * file is "present" here, because the contents are never parsed.
 */
export async function tokenFileState(provider: string): Promise<TokenFileState> {
  try {
    await stat(fallbackPath(provider));
    return "present";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return "absent";
    logger.debug("storage", "OAuth token file state unreadable", {
      provider,
      error: code ?? (err instanceof Error ? err.name : typeof err),
    });
    return "unreadable";
  }
}

/**
 * Delete stored OAuth tokens for a provider (removes the 0600 file).
 */
export async function deleteTokens(provider: string): Promise<void> {
  try {
    await unlink(fallbackPath(provider));
  } catch (err) {
    // Ignored — the file may not exist (ENOENT is the normal case).
    logger.debug("storage", "OAuth token delete failed", {
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
