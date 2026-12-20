/**
 * src/orchestrator/subagent-compactor-history.ts
 *
 * Measure message content and find history boundaries for the in-loop compactor: the char cost
 * of a message, the index where the verbatim tail starts, and the turn-safe history slice.
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports the public names for its existing importers.
 */

import type { ModelMessage } from "ai";

/** Approximate char cost of one ModelMessage's content. Mirrors recording.ts. */
export function messageChars(msg: ModelMessage): number {
  const content = msg.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content as ReadonlyArray<Record<string, unknown>>) {
    const t = part.type as string | undefined;
    if (t === "text") n += (part.text as string | undefined)?.length ?? 0;
    else if (t === "reasoning") n += (part.text as string | undefined)?.length ?? 0;
    else if (t === "tool-call") {
      const input = part.input;
      n += typeof input === "string" ? input.length : JSON.stringify(input ?? "").length;
      n += (part.toolName as string | undefined)?.length ?? 0;
    } else if (t === "tool-result") {
      const output = part.output;
      n += JSON.stringify(output ?? "").length;
    }
  }
  return n;
}

export function cumulativeMessageChars(messages: ReadonlyArray<ModelMessage>): number {
  let total = 0;
  for (const m of messages) total += messageChars(m);
  return total;
}

/**
 * Find the index of the first message in the LAST `keepLastTurns` tool turns.
 * A turn boundary lives at every `tool`-role message — that message carries
 * the tool result(s). Returns 0 if there are not enough tool turns to skip
 * (in which case nothing is compacted because the whole tail is "recent").
 */
export function findKeepFromIndex(messages: ReadonlyArray<ModelMessage>, keepLastTurns: number): number {
  if (keepLastTurns <= 0) return messages.length;
  const toolMessageIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "tool") toolMessageIndices.push(i);
  }
  if (toolMessageIndices.length <= keepLastTurns) return messages.length;
  // We want the FIRST kept turn to start at the assistant message immediately
  // before the (keepLastTurns)-from-last tool message. Approximate by anchoring
  // on the tool message itself and stepping back one message to grab the
  // assistant tool-call that preceded it.
  const anchor = toolMessageIndices[toolMessageIndices.length - keepLastTurns]!;
  return Math.max(0, anchor - 1);
}

export function buildSlimContext(msgs: ModelMessage[]): ModelMessage[] {
  return msgs.slice(-6); // goal + last 2 turns + refs (YAGNI)
}

/**
 * Safely slice message history to keep at most `maxMessages` messages.
 * Preserves the system message(s) at the front and ensures that the slice
 * starts with a "user" message and does not split assistant tool calls and
 * corresponding tool results.
 */
export function sliceMessageHistory(messages: ReadonlyArray<ModelMessage>, maxMessages = 30): ModelMessage[] {
  if (messages.length <= maxMessages) return messages as ModelMessage[];

  // Find all user message indices (excluding system messages)
  const userIndices: number[] = [];
  for (let idx = 0; idx < messages.length; idx++) {
    if (messages[idx]?.role === "user") {
      userIndices.push(idx);
    }
  }

  if (userIndices.length === 0) {
    return messages as ModelMessage[];
  }

  // Group messages into turns.
  // Each turn is a range [start, end] inclusive.
  const turns: { start: number; end: number }[] = [];
  for (let idx = 0; idx < userIndices.length; idx++) {
    const start = userIndices[idx]!;
    const end = idx + 1 < userIndices.length ? userIndices[idx + 1]! - 1 : messages.length - 1;
    turns.push({ start, end });
  }

  // Accumulate turns from the end, up to maxMessages
  let keptMessagesCount = 0;
  let keepFromIndex = -1;

  for (let idx = turns.length - 1; idx >= 0; idx--) {
    const turn = turns[idx]!;
    const turnLength = turn.end - turn.start + 1;

    if (keptMessagesCount === 0 || keptMessagesCount + turnLength <= maxMessages) {
      keptMessagesCount += turnLength;
      keepFromIndex = turn.start;
    } else {
      break;
    }
  }

  if (keepFromIndex === -1) {
    return messages as ModelMessage[];
  }

  const kept = messages.slice(keepFromIndex);
  const systemMessages = messages.filter((m) => m.role === "system");
  return [...systemMessages, ...kept];
}
