/**
 * src/providers/strategies/anthropic.strategy.ts
 *
 * Phase 12.2-G4 — Anthropic provider strategy. Wraps `@ai-sdk/anthropic`
 * and exposes both `chat` and `responses` model factories.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { wrapLanguageModel } from "ai";
import { foldProviderSystemMessages } from "../../orchestrator/system-message-fold.js";
import { logger } from "../../utils/logger.js";
import { loadUserSettings } from "../../utils/settings.js";
import { getProviderCapabilities, type ProviderCapabilities } from "../capabilities.js";
import type { ProviderFactory } from "../runtime.js";
import type { ProviderId } from "../types.js";
import { BaseProviderStrategy, type CreateFactoryOpts, keylessFactory } from "./base.strategy.js";

const PREFIX_MISMATCH = "The block is bound to a different conversation";

function isThinkingBlock(type: string | undefined): boolean {
  return type === "thinking" || type === "redacted_thinking";
}

const recoverThinkingPrefix: typeof fetch = async (url, init) => {
  const response = await fetch(url, init);
  if (response.status !== 400 || typeof init?.body !== "string") return response;

  let error: { error?: { type?: string; message?: string } } | null;
  try {
    error = (await response.clone().json()) as typeof error;
  } catch (err) {
    logger.file("debug", "router", "Unable to parse Anthropic 400 for thinking recovery", {
      error: err instanceof Error ? err.name : typeof err,
    });
    return response;
  }
  const message = error?.error?.message;
  if (
    error?.error?.type !== "invalid_request_error" ||
    typeof message !== "string" ||
    !message.includes(PREFIX_MISMATCH)
  ) {
    return response;
  }

  // The Anthropic SDK sends a JSON string with content block arrays.
  const body = JSON.parse(init.body) as { messages?: Array<{ role: string; content: Array<{ type: string }> }> };
  const messages = body.messages;
  if (!messages?.length) return response;
  const match = /^messages\.(\d+)\.content\.(\d+):/.exec(message);
  const firstMessage = Number(match?.[1]);
  const firstBlock = Number(match?.[2]);
  // The API can merge adjacent messages when calculating the error position.
  const exactPosition =
    isThinkingBlock(messages[firstMessage]?.content[firstBlock]?.type) &&
    !messages.some((msg, i) => msg.role === "system" || msg.role === messages[i - 1]?.role);

  let removed = 0;
  const repaired = messages.flatMap((msg, index) => {
    const content = msg.content.filter((part, partIndex) => {
      const beforeMismatch =
        exactPosition && (index < firstMessage || (index === firstMessage && partIndex < firstBlock));
      if (beforeMismatch || !isThinkingBlock(part.type)) return true;
      removed++;
      return false;
    });
    return content.length ? [{ ...msg, content }] : [];
  });
  if (!removed || !repaired.length) return response;

  logger.file("warn", "router", "Retrying Anthropic request after a thinking prefix mismatch", { removed });
  const headers = new Headers(init.headers);
  headers.delete("content-length");
  return fetch(url, { ...init, headers, body: JSON.stringify({ ...body, messages: repaired }) });
};

export class AnthropicStrategy extends BaseProviderStrategy {
  readonly id = "anthropic" satisfies ProviderId;
  readonly capabilities: ProviderCapabilities = getProviderCapabilities("anthropic");

  createFactory(opts: CreateFactoryOpts): ProviderFactory {
    // No credential: fail locally rather than let the SDK read ANTHROPIC_API_KEY
    // from the environment (Anthropic has no subscription/OAuth path here).
    if (!opts.apiKey) return keylessFactory(this.id);
    const workspaceId = loadUserSettings()?.providers?.[this.id]?.workspaceId?.trim();
    const headers = new Headers(opts.headers);
    const workspaceHeader = this.capabilities.workspaceSetup()?.header;
    if (workspaceId && workspaceHeader && !headers.has(workspaceHeader)) {
      headers.set(workspaceHeader, workspaceId);
    }
    const p = createAnthropic({
      apiKey: opts.apiKey,
      baseURL: opts.baseURL,
      headers: Object.fromEntries(headers),
      fetch: recoverThinkingPrefix,
    });
    const factory: ProviderFactory = (modelId: string) =>
      wrapLanguageModel({
        model: p(modelId),
        middleware: {
          specificationVersion: "v3",
          transformParams: async ({ params }) => ({ ...params, prompt: foldProviderSystemMessages(params.prompt) }),
        },
      });
    // biome-ignore lint/suspicious/noExplicitAny: ai-sdk responses() typed any
    factory.responses = (modelId: string) => (p as any).responses(modelId);
    return factory;
  }
}
