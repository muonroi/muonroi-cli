/**
 * src/orchestrator/subagent-compactor-reasoning.ts
 *
 * Strip reasoning parts that carry no provider replay metadata from an assistant message.
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports hasReasoningReplayMetadata for its existing importers.
 */

import type { ModelMessage } from "ai";

export function hasReasoningReplayMetadata(providerOptions: unknown): boolean {
  if (!providerOptions || typeof providerOptions !== "object") return false;
  // Provider adapters replay these fields even when the reasoning text is empty.
  return Object.values(providerOptions).some((options: unknown) => {
    if (!options || typeof options !== "object") return false;
    const { itemId, reasoningEncryptedContent, signature, redactedData } = options as Record<string, unknown>;
    return [itemId, reasoningEncryptedContent, signature, redactedData].some(
      (value) => typeof value === "string" && value.length > 0,
    );
  });
}

export function stripAssistantReasoning(msg: ModelMessage): ModelMessage {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
  const content = msg.content.filter(
    (part) => part.type !== "reasoning" || hasReasoningReplayMetadata(part.providerOptions),
  );
  return content.length === msg.content.length ? msg : { ...msg, content };
}
