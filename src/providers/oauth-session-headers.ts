/**
 * src/providers/oauth-session-headers.ts
 *
 * The ChatGPT Codex OAuth backend (chatgpt.com/backend-api/codex) keys its
 * prompt cache on the `session-id` HTTP header, NOT on the request-body
 * `prompt_cache_key`. Without the header the backend assigns a fresh random
 * key per request, so cached_tokens is 0 on every call. OpenAI's Codex CLI
 * sends `session-id` + `thread-id`; this wrapper derives both from the body
 * `prompt_cache_key` the AI SDK already emits.
 */

import { createHash } from "node:crypto";
import { logger } from "../utils/logger.js";

const HEX32 = /^[0-9a-f]{32}$/;

function formatUuid(hex32: string): string {
  return `${hex32.slice(0, 8)}-${hex32.slice(8, 12)}-${hex32.slice(12, 16)}-${hex32.slice(16, 20)}-${hex32.slice(20, 32)}`;
}

/** Deterministic UUID-shaped id for a prompt cache key. */
export function promptCacheKeyToUuid(key: string): string {
  if (HEX32.test(key)) return formatUuid(key);
  return formatUuid(createHash("sha256").update(key).digest("hex").slice(0, 32));
}

/** Kill switch: `MUONROI_OAUTH_SESSION_HEADER=0` restores legacy (no header) behavior. */
export function oauthSessionHeaderEnabled(): boolean {
  return process.env.MUONROI_OAUTH_SESSION_HEADER !== "0";
}

export function withOAuthSessionHeaders(baseFetch: typeof fetch): typeof fetch {
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (typeof init?.body !== "string") return baseFetch(input, init);

    let key: unknown;
    try {
      key = (JSON.parse(init.body) as { prompt_cache_key?: unknown } | null)?.prompt_cache_key;
    } catch (error) {
      logger.file("debug", "cli", "oauth session header: body not JSON", { error });
      return baseFetch(input, init);
    }
    if (typeof key !== "string" || key.length === 0) return baseFetch(input, init);

    const headers = new Headers(init.headers);
    const id = promptCacheKeyToUuid(key);
    if (!headers.has("session-id")) headers.set("session-id", id);
    if (!headers.has("thread-id")) headers.set("thread-id", id);
    return baseFetch(input, { ...init, headers });
  };
  return wrapped as typeof fetch;
}
