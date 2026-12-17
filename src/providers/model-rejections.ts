/**
 * src/providers/model-rejections.ts
 *
 * Durable memory of "this account cannot use this model". The catalog has no
 * entitlement field, so the only signal is the provider's own refusal (e.g. the
 * HTTP 400 "The '<model>' model is not supported when using Codex with a ChatGPT
 * account"). Session 2026-12-17 07:26 dispatched an explore worker on such a
 * model and every new session would repeat the failed dispatch, because the only
 * memory was the per-session delegation scan. Rejections are therefore stored in
 * `<muonroiHome>/model-rejections.json`, keyed by (provider, authMode, modelId):
 * a subscription refusal says nothing about the same model on an API key.
 *
 * Nothing here may throw into the dispatch path: a missing file is "no
 * rejections", a corrupt/unwritable one is logged and treated the same.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { atomicWriteJSON } from "../storage/atomic-io.js";
import { withFileLock } from "../utils/file-lock.js";
import { logger } from "../utils/logger.js";
import { muonroiHome } from "../utils/muonroi-home.js";
import { providerHasSubscriptionLogin } from "./keychain.js";
import type { ProviderId } from "./types.js";

export type RejectionAuthMode = "subscription" | "api-key";

export interface ModelRejection {
  provider: string;
  authMode: RejectionAuthMode;
  modelId: string;
  reason: string;
  /** ISO timestamp of the most recent refusal. */
  at: string;
}

export const MODEL_REJECTION_TTL_MS = 7 * 24 * 3600 * 1000;
const REASON_MAX_CHARS = 200;
const FILE_NAME = "model-rejections.json";

function storePath(): string {
  return path.join(muonroiHome(), FILE_NAME);
}

/** Env override in hours; unset, empty or non-positive falls back to the default. */
function ttlMs(): number {
  const hours = Number(process.env.MUONROI_MODEL_REJECTION_TTL_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : MODEL_REJECTION_TTL_MS;
}

function isRejection(value: unknown): value is ModelRejection {
  const v = value as Partial<ModelRejection> | null;
  return (
    !!v &&
    typeof v.provider === "string" &&
    (v.authMode === "subscription" || v.authMode === "api-key") &&
    typeof v.modelId === "string" &&
    typeof v.reason === "string" &&
    typeof v.at === "string" &&
    Number.isFinite(Date.parse(v.at))
  );
}

async function readEntries(): Promise<ModelRejection[]> {
  const file = storePath();
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    logger.warn("providers", "model-rejections: store unreadable, treating as empty", {
      operation: "read",
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { entries?: unknown };
    return Array.isArray(parsed?.entries) ? parsed.entries.filter(isRejection) : [];
  } catch (err) {
    logger.warn("providers", "model-rejections: store corrupt, treating as empty", {
      operation: "parse",
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Persist a refusal. Re-recording the same (provider, authMode, modelId) replaces it. Never throws. */
export async function recordModelRejection(entry: Omit<ModelRejection, "at"> & { at?: string }): Promise<void> {
  const file = storePath();
  const next: ModelRejection = {
    provider: entry.provider,
    authMode: entry.authMode,
    modelId: entry.modelId,
    reason: entry.reason.slice(0, REASON_MAX_CHARS),
    at: entry.at ?? new Date().toISOString(),
  };
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await withFileLock(file, async () => {
      const kept = (await readEntries()).filter(
        (e) => !(e.provider === next.provider && e.authMode === next.authMode && e.modelId === next.modelId),
      );
      await atomicWriteJSON(file, { entries: [...kept, next] });
    });
  } catch (err) {
    logger.warn("providers", "model-rejections: could not persist rejection", {
      operation: "record",
      file,
      provider: next.provider,
      modelId: next.modelId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Unexpired rejections for one provider + auth mode, modelId -> entry. */
export async function rejectedModelEntries(
  provider: string,
  authMode: RejectionAuthMode,
  now: number = Date.now(),
): Promise<Map<string, ModelRejection>> {
  const ttl = ttlMs();
  const out = new Map<string, ModelRejection>();
  for (const e of await readEntries()) {
    if (e.provider !== provider || e.authMode !== authMode) continue;
    if (now - Date.parse(e.at) > ttl) continue;
    out.set(e.modelId, e);
  }
  return out;
}

/** Unexpired rejections for one provider + auth mode, modelId -> reason. */
export async function rejectedModels(
  provider: string,
  authMode: RejectionAuthMode,
  now?: number,
): Promise<Map<string, string>> {
  return new Map([...(await rejectedModelEntries(provider, authMode, now))].map(([id, e]) => [id, e.reason]));
}

/** The credential kind the provider is currently used with: a subscription login wins over a key. */
export async function currentAuthMode(provider: ProviderId): Promise<RejectionAuthMode> {
  try {
    return (await providerHasSubscriptionLogin(provider)) ? "subscription" : "api-key";
  } catch (err) {
    logger.warn("providers", "model-rejections: login probe failed, assuming api-key", {
      operation: "currentAuthMode",
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
    return "api-key";
  }
}

/** Active rejections for each provider under the credential kind it is currently used with. */
export async function currentAccountRejections(
  providers: Iterable<ProviderId>,
  now?: number,
): Promise<ModelRejection[]> {
  const out: ModelRejection[] = [];
  for (const provider of providers) {
    const entries = await rejectedModelEntries(provider, await currentAuthMode(provider), now);
    out.push(...entries.values());
  }
  return out;
}
