import { loadEnvFileIntoProcess } from "../env-store.js";
import { setDiscoveredModels } from "./catalog.js";
import { type CustomProviderConfig, getCustomProviders } from "./config.js";
import { loadKeyForCustomProvider } from "./keys.js";
import { refuseRedirects } from "./no-redirect-fetch.js";

const DEFAULT_TIMEOUT_MS = 5_000;

/** Required `anthropic-version` header of the Anthropic-compatible `/models` endpoint. */
const ANTHROPIC_VERSION = "2023-06-01";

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
 * Ask a custom provider's `/models` endpoint which models it serves. Never throws: every failure
 * (missing key, network, timeout, HTTP status, bad JSON, no ids) is returned as `{ ok: false }`.
 */
export async function discoverModels(cfg: CustomProviderConfig, opts: DiscoverOptions = {}): Promise<DiscoverResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = refuseRedirects(opts.fetchImpl);
  let key: string;
  try {
    key = loadKeyForCustomProvider(cfg);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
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

/**
 * Discover models for every `models: "discover"` provider, in parallel, and store the results for
 * `loadCatalog()`. A failing provider logs ONE warning and contributes no rows; this never throws.
 * Memory only: nothing is cached on disk.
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
      if (result.ok) setDiscoveredModels(p.name, result.ids);
      else console.warn(`[custom-providers] model discovery failed for "${p.name}": ${result.reason}`);
    }),
  );
}
