import { MCP_KEY_ENVS } from "../../mcp/mcp-keychain.js";
import { loadUserSettings, type UserSettings } from "../../utils/settings.js";
import { ENV_BY_PROVIDER } from "../keychain.js";
import { ALL_PROVIDER_IDS } from "../types.js";

export type CustomProtocol = "openai-chat" | "openai-responses" | "anthropic";

export interface CustomProviderConfig {
  name: string;
  protocol: CustomProtocol;
  baseURL: string;
  apiKeyEnv: string;
  models: string[] | "discover";
  contextWindow?: Record<string, number>;
}

export const CUSTOM_PROTOCOLS: readonly string[] = ["openai-chat", "openai-responses", "anthropic"];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * First path segments of the official catalog's ids and aliases (`opencode` for `opencode/glm-5.1`).
 * Set by `loadCatalog()` before it reads the custom providers; empty until the catalog loads.
 */
let officialIdPrefixes: ReadonlySet<string> = new Set();

export function setOfficialIdPrefixes(prefixes: Iterable<string>): void {
  officialIdPrefixes = new Set(prefixes);
}

/** True when `segment/...` is a form the official catalog itself uses (its ids, aliases or gateway prefix). */
export function isOfficialIdPrefix(segment: string): boolean {
  return officialIdPrefixes.has(segment);
}

/** Entries already warned about in this process (key = name + reason). */
const warned = new Set<string>();

function warnOnce(name: string, reason: string): void {
  const key = `${name}\u0000${reason}`;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[custom-providers] skipping provider "${name}": ${reason}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Why `env` may never be a custom provider's key variable, or undefined when it may. A custom key is
 * sent to a third-party host and `/provider remove` clears it, so a variable that holds another secret
 * (an official provider's key, an MCP key, any MUONROI_* setting) must never be one. Windows env names
 * are case-insensitive, so compare lowercased. ENV_BY_PROVIDER is read lazily (keychain may import us later).
 */
export function reservedKeyEnvReason(env: string): string | undefined {
  const lower = env.toLowerCase();
  if (lower.startsWith("muonroi_")) return "a muonroi-cli variable (MUONROI_*)";
  if (Object.values(ENV_BY_PROVIDER).some((e) => e.toLowerCase() === lower))
    return "a built-in provider's key variable";
  if (MCP_KEY_ENVS.some((e) => e.toLowerCase() === lower)) return "an MCP server's key variable";
  return undefined;
}

/**
 * Validate one `customProviders` entry. Returns the normalized config, or the reason it is refused.
 * `usedEnvs` holds the lowercased `apiKeyEnv` of the entries already accepted.
 */
export function validateCustomProvider(
  name: string,
  raw: unknown,
  usedEnvs: ReadonlySet<string>,
): CustomProviderConfig | string {
  if (!NAME_RE.test(name)) return "name must match /^[a-z0-9][a-z0-9-]{0,31}$/ (lowercase, no '/')";
  if ((ALL_PROVIDER_IDS as readonly string[]).includes(name)) return "name collides with a built-in provider";
  // `<name>/<model>` would share a namespace with official ids and aliases, which always win.
  if (officialIdPrefixes.has(name)) {
    return `name collides with the official catalog's "${name}/..." model ids; pick another name`;
  }
  if (!isRecord(raw)) return "entry must be an object";

  const { protocol, baseURL, apiKeyEnv, models, contextWindow } = raw;
  if (typeof protocol !== "string" || !CUSTOM_PROTOCOLS.includes(protocol)) {
    return `protocol must be one of ${CUSTOM_PROTOCOLS.join(", ")}`;
  }
  if (typeof baseURL !== "string") return "baseURL must be an http(s) URL";
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch (err) {
    return `baseURL is not a valid URL (${err instanceof Error ? err.message : String(err)})`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "baseURL must be an http(s) URL";
  // Settings are plaintext, `/provider list` prints the URL and discovery errors quote it: a secret
  // inside it would leak. The reason never echoes the URL.
  if (url.username || url.password) {
    return "baseURL must not carry a user name or password; store the key with the key prompt (/provider add)";
  }
  if (url.search) {
    return "baseURL must not carry a query string; store the key with the key prompt (/provider add)";
  }
  if (typeof apiKeyEnv !== "string" || !ENV_RE.test(apiKeyEnv)) {
    return "apiKeyEnv must be an environment variable name ([A-Za-z_][A-Za-z0-9_]*)";
  }
  const reserved = reservedKeyEnvReason(apiKeyEnv);
  if (reserved) return `apiKeyEnv "${apiKeyEnv}" is ${reserved}; use a dedicated variable`;
  const envKey = apiKeyEnv.toLowerCase();
  if (usedEnvs.has(envKey)) return `apiKeyEnv "${apiKeyEnv}" is already used by another custom provider`;

  if (protocol === "anthropic" && !/\/v1\/?$/.test(url.pathname)) {
    // @ai-sdk/anthropic appends only `/messages`; without `/v1` every request 404s.
    return "the anthropic protocol baseURL must end with /v1 (e.g. https://host/anthropic/v1)";
  }

  let modelList: string[] | "discover";
  if (models === "discover") {
    modelList = "discover";
  } else if (
    Array.isArray(models) &&
    models.length > 0 &&
    models.every((m) => typeof m === "string" && m.trim() !== "")
  ) {
    modelList = [...new Set((models as string[]).map((m) => m.trim()))];
  } else {
    return 'models must be a non-empty array of model ids or "discover"';
  }

  const cfg: CustomProviderConfig = {
    name,
    protocol: protocol as CustomProtocol,
    baseURL,
    apiKeyEnv,
    models: modelList,
  };
  if (isRecord(contextWindow)) {
    const kept: Record<string, number> = {};
    for (const [model, n] of Object.entries(contextWindow)) {
      if (typeof n === "number" && Number.isInteger(n) && n > 0) kept[model] = n;
    }
    if (Object.keys(kept).length > 0) cfg.contextWindow = kept;
  }
  return cfg;
}

/**
 * Validated custom providers from user settings. Reads settings fresh on every
 * call (unless `settings` is injected) so `/provider add` needs no restart.
 * Invalid entries are skipped and warned once per process; never throws.
 */
export function getCustomProviders(settings?: UserSettings): CustomProviderConfig[] {
  const raw = (settings ?? loadUserSettings())?.customProviders;
  if (!isRecord(raw)) return [];
  const out: CustomProviderConfig[] = [];
  const usedEnvs = new Set<string>();
  for (const [name, entry] of Object.entries(raw)) {
    const result = validateCustomProvider(name, entry, usedEnvs);
    if (typeof result === "string") warnOnce(name, result);
    else {
      usedEnvs.add(result.apiKeyEnv.toLowerCase());
      out.push(result);
    }
  }
  return out;
}

export function getCustomProvider(name: string): CustomProviderConfig | undefined {
  return getCustomProviders().find((p) => p.name === name);
}

export function isCustomProvider(name: string): boolean {
  return getCustomProvider(name) !== undefined;
}

export function customModelId(name: string, model: string): string {
  return `${name}/${model}`;
}

/** Split "name/model" into its parts, only when `name` is a configured custom provider. */
export function splitCustomModelId(id: string): { name: string; model: string } | undefined {
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) return undefined;
  const name = id.slice(0, slash);
  if (!isCustomProvider(name)) return undefined;
  return { name, model: id.slice(slash + 1) };
}
