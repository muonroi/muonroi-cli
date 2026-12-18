import { getModelInfo } from "../../models/registry.js";
import { redactSecrets } from "../../utils/logger.js";
import { redactor } from "../../utils/redactor.js";
import { getCurrentModel, getExplicitModelPreference } from "../../utils/settings.js";
import { loadEnvFileIntoProcess } from "../env-store.js";
import { clearDiscoveredModels, setDiscoveredModels } from "./catalog.js";
import { type CustomProviderConfig, getCustomProviders, splitCustomModelId } from "./config.js";
import { loadKeyForCustomProvider } from "./keys.js";
import { refuseRedirects } from "./no-redirect-fetch.js";

const DEFAULT_TIMEOUT_MS = 5_000;

/** Required `anthropic-version` header of the Anthropic-compatible `/models` endpoint. */
const ANTHROPIC_VERSION = "2023-06-01";

/** Redacted reason of each provider's last failed discovery in this process; cleared on success. */
const discoveryFailures = new Map<string, string>();

export type DiscoverResult = { ok: true; ids: string[] } | { ok: false; reason: string };

export interface DiscoverOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** `<baseURL>/models`. String concat on purpose: `new URL("/models", base)` would drop a path prefix. */
function modelsUrl(baseURL: string): string {
  return `${baseURL.trim().replace(/\/+$/, "")}/models`;
}

function authHeaders(cfg: CustomProviderConfig, key: string): Record<string, string> {
  return cfg.protocol === "anthropic"
    ? { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION }
    : { Authorization: `Bearer ${key}` };
}

/** OpenAI- and Anthropic-style `{ data: [{ id }] }`; anything else yields no ids. */
function parseIds(body: unknown): string[] {
  const data = typeof body === "object" && body !== null ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const item of data) {
    const id = typeof item === "object" && item !== null ? (item as { id?: unknown }).id : undefined;
    if (typeof id === "string" && id.trim() !== "") ids.push(id.trim());
  }
  return [...new Set(ids)];
}

/** `fetch failed` alone hides the cause (e.g. a refused redirect); append the cause's message. */
function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : undefined;
  return cause && !err.message.includes(cause) ? `${err.message} (${cause})` : err.message;
}

/**
 * Ask a custom provider's `/models` endpoint which models it serves, with the key from its env var.
 * Never throws: every failure (missing key, network, timeout, HTTP status, bad JSON, no ids) is
 * returned as `{ ok: false }`.
 */
export async function discoverModels(cfg: CustomProviderConfig, opts: DiscoverOptions = {}): Promise<DiscoverResult> {
  let key: string;
  try {
    key = loadKeyForCustomProvider(cfg);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  return listModelsWithKey(cfg, key, opts);
}

/**
 * `GET <baseURL>/models` with an explicit key. Only for the `/provider add` probe, which tests a key
 * that is not stored yet; everything else goes through {@link discoverModels}. Never throws.
 */
export async function listModelsWithKey(
  cfg: CustomProviderConfig,
  key: string,
  opts: DiscoverOptions = {},
): Promise<DiscoverResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = refuseRedirects(opts.fetchImpl);
  const url = modelsUrl(cfg.baseURL);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(url, {
      headers: { Accept: "application/json", ...authHeaders(cfg, key) },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status} from ${url}` };
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      if (controller.signal.aborted) return { ok: false, reason: `timeout after ${timeoutMs}ms` };
      return { ok: false, reason: `response is not JSON (${err instanceof Error ? err.message : String(err)})` };
    }
    const ids = parseIds(body);
    if (ids.length === 0) return { ok: false, reason: "response lists no models" };
    return { ok: true, ids };
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, reason: `timeout after ${timeoutMs}ms` };
    return { ok: false, reason: describeFetchError(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** A failure reason is endpoint-controlled text: scrub known key shapes and every enrolled secret before printing. */
export function redactReason(reason: string): string {
  return redactSecrets(redactor.redact(reason));
}

/**
 * Discover models for every `models: "discover"` provider, in parallel, and store the results for
 * `loadCatalog()`. A failing provider logs ONE warning and contributes no rows; this never throws.
 * A failure also drops the ids of an earlier success: a refresh that cannot reach the endpoint must not
 * keep serving a model list nobody can vouch for. Memory only: nothing is cached on disk.
 */
export async function discoverAllCustomModels(
  providers: readonly CustomProviderConfig[] = getCustomProviders(),
  opts: DiscoverOptions = {},
): Promise<void> {
  const targets = providers.filter((p) => p.models === "discover");
  if (targets.length === 0) return;
  // Custom provider keys may live in the env-store file; loadCatalog() loads it too, but later.
  loadEnvFileIntoProcess();
  await Promise.all(
    targets.map(async (p) => {
      const result = await discoverModels(p, opts);
      if (result.ok) {
        discoveryFailures.delete(p.name);
        setDiscoveredModels(p.name, result.ids);
        return;
      }
      clearDiscoveredModels(p.name);
      const reason = redactReason(result.reason);
      discoveryFailures.set(p.name, reason);
      console.warn(
        `[custom-providers] model discovery failed for "${p.name}": ${reason}; ` +
          "its models are hidden until discovery succeeds",
      );
    }),
  );
}

/**
 * The TUI's boot notice when discovery hid the configured model: `getCurrentModel()` then falls back to
 * another model, and the console warning above is printed before the TUI covers it. Names the provider,
 * why its models are missing and the model this session uses instead; undefined when nothing changed.
 */
export function discoveryModelSwapNotice(): string | undefined {
  const preference = getExplicitModelPreference();
  if (!preference) return undefined;
  const custom = splitCustomModelId(preference.modelId);
  if (!custom) return undefined;
  const reason = discoveryFailures.get(custom.name);
  if (reason === undefined || getModelInfo(preference.modelId)) return undefined;
  const current = getCurrentModel();
  if (current === preference.modelId) return undefined;
  return (
    `Custom provider '${custom.name}' could not list its models (${reason}), so your ${preference.source} ` +
    `model ${preference.modelId} is unavailable: this session uses ${current}.`
  );
}

/**
 * The one way an entry point loads the model catalog: discover `models: "discover"` providers first,
 * then build the catalog. `loadCatalog()` alone would leave those providers with no rows.
 */
export async function discoverThenLoadCatalog(): Promise<void> {
  await discoverAllCustomModels();
  const { loadCatalog } = await import("../../models/registry.js");
  await loadCatalog();
}
