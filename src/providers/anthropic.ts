/**
 * src/providers/anthropic.ts
 *
 * Anthropic adapter (legacy `createAdapter` path). This module never reads a key
 * from the environment: the caller passes `config.apiKey` (resolved through
 * `loadKeyForProvider`, which owns the ambient-key policy). The former
 * `loadAnthropicKey` / `streamAnthropicMessage` Phase 0 helpers read
 * ANTHROPIC_API_KEY directly, had no callers, and were removed.
 *
 * Security invariants:
 *   - redactor.enrollSecret(key) is called BEFORE any log line that might contain the key.
 *
 * Streaming (AI SDK v6 with @ai-sdk/anthropic):
 *   - streamText() returns a result synchronously; result.fullStream is the async iterator.
 *   - Event field names are v6-locked per context7 verification 2026-04-29:
 *       text-delta: chunk.text (NOT textDelta)
 *       tool-call:  chunk.toolCallId, chunk.toolName, chunk.input
 *       tool-result: chunk.toolCallId, chunk.output
 *       finish:     chunk.finishReason, chunk.totalUsage ?? chunk.usage
 *       error:      chunk.error
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { streamText } from "ai";
import { redactor } from "../utils/redactor.js";
import { streamFromFullStream } from "./stream-loop.js";
import type { Adapter, AdapterRequest, ProviderConfig, ProviderStream } from "./types.js";

// ---------------------------------------------------------------------------
// Phase 1 — Adapter interface implementation
// ---------------------------------------------------------------------------

/**
 * Create an Anthropic adapter satisfying the Adapter interface.
 * Enrolls the API key with the redactor before any potential log.
 */
export function createAnthropicAdapter(config: ProviderConfig): Adapter {
  if (config.apiKey && !config.oauthHeaders) {
    redactor.enrollSecret(config.apiKey);
  }

  // When OAuth headers are present, hand auth off to extraHeaders. Anthropic SDK
  // requires an apiKey field for config validation, so we pass a placeholder
  // that the OAuth `Authorization` header overrides at request time.
  //
  // `config.baseURL` is threaded like every other adapter (see openai.ts /
  // openai-compatible.ts). This one used to drop it, so a caller running
  // anthropic through a third-party gateway silently hit api.anthropic.com and
  // got "invalid x-api-key" — the gateway's key rejected by the real API. Left
  // undefined the SDK still defaults to api.anthropic.com/v1, so callers that
  // pass nothing are unaffected.
  const provider = config.oauthHeaders
    ? createAnthropic({ apiKey: "oauth", baseURL: config.baseURL, headers: config.oauthHeaders })
    : createAnthropic({ apiKey: config.apiKey, baseURL: config.baseURL });

  return {
    id: "anthropic",
    async *stream(req: AdapterRequest): ProviderStream {
      const result = streamText({
        model: provider(config.model),
        messages: req.messages,
        tools: req.tools as any,
        toolChoice: req.toolChoice as any,
        abortSignal: req.abortSignal,
      });
      yield* streamFromFullStream(result.fullStream);
    },
  };
}
