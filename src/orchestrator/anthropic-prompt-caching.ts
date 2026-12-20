/**
 * src/orchestrator/anthropic-prompt-caching.ts
 *
 * Place the Anthropic prompt-cache breakpoint on the last parts-capable message.
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports both functions for its existing importers.
 */

import type { ModelMessage } from "ai";

/**
 * The model gate for Anthropic cache breakpoints, shared by every caller that
 * places one (this file's applyAnthropicPromptCaching and the council's
 * system-message breakpoint in council/llm.ts).
 */
export function isAnthropicPromptCachingModel(modelId: string): boolean {
  return modelId.startsWith("claude");
}

/**
 * Injects Anthropic prompt caching (cacheControl) into the last message's content
 * block(s) if the model is Claude (starts with 'claude').
 * Creates a copy of the messages array and the last message to avoid mutating in-place.
 *
 * The breakpoint is placed on the last message that can CARRY content parts.
 * A `system` message may only have string content in the AI SDK's ModelMessage
 * schema, so rewriting one into `[{type:"text",…}]` — which the string branch
 * below does unconditionally — made `streamText` throw
 * `AI_InvalidPromptError: The messages do not match the ModelMessage[] schema`
 * before any request went out. That is not hypothetical: the EE recall-ledger
 * nag ("N earlier EE hint(s) still unrated") is pushed as a trailing
 * `{role:"system", content: <string>}`, so on any claude model a turn that had
 * pending unrated hints died with a schema error and zero output (session
 * e8a11770b19b, reproduced headlessly). Skipping past trailing system messages
 * keeps the cache prefix valid — it just ends one message earlier.
 */
export function applyAnthropicPromptCaching(messages: readonly ModelMessage[], modelId: string): ModelMessage[] {
  if (!isAnthropicPromptCachingModel(modelId)) {
    return messages as ModelMessage[];
  }
  if (messages.length === 0) {
    return messages as ModelMessage[];
  }

  const newMessages = [...messages];
  let lastIndex = newMessages.length - 1;
  while (lastIndex >= 0 && newMessages[lastIndex]?.role === "system") lastIndex--;
  // Nothing but system messages — there is no parts-capable message to anchor
  // the breakpoint on, so leave the prompt exactly as it came in.
  if (lastIndex < 0) return messages as ModelMessage[];
  const originalLastMsg = newMessages[lastIndex];
  if (!originalLastMsg) return messages as ModelMessage[];

  const lastMsg = { ...originalLastMsg };

  if (typeof lastMsg.content === "string") {
    lastMsg.content = [
      {
        type: "text",
        text: lastMsg.content,
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral" as const } },
        },
      },
    ];
  } else if (Array.isArray(lastMsg.content)) {
    const content = [...lastMsg.content] as any[];
    const lastBlockIndex = content.length - 1;
    if (lastBlockIndex >= 0) {
      const lastBlock = { ...content[lastBlockIndex] };
      lastBlock.providerOptions = {
        ...lastBlock.providerOptions,
        anthropic: { cacheControl: { type: "ephemeral" as const } },
      };
      content[lastBlockIndex] = lastBlock;
      lastMsg.content = content as any;
    }
  }

  newMessages[lastIndex] = lastMsg;
  return newMessages;
}
