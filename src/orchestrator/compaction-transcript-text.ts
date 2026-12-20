/**
 * src/orchestrator/compaction-transcript-text.ts
 *
 * Render messages as the text the summarizer and the proposer read: per-role text extraction,
 * tool-result stringify with head/tail truncation, and the whole-conversation serialization.
 *
 * Moved verbatim from compaction.ts (docs/superpowers/plans/2026-12-20-compaction-module-split.md),
 * which re-exports the public names for its existing importers.
 */

import type { ModelMessage } from "ai";
import { logger } from "../utils/logger.js";
import { getCompactionSummaryText, isCompactionSummaryMessage } from "./compaction-summary-message.js";
import { containsEncryptedReasoning } from "./reasoning";

const TOOL_RESULT_MAX_CHARS = 8000;

export const TOOL_RESULT_MAX_CHARS_CONFIGURABLE = 8000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getTextParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];

  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
      continue;
    }
    if (part.type === "reasoning" && typeof part.text === "string") {
      if (!containsEncryptedReasoning(part.text)) {
        parts.push(part.text);
      }
      continue;
    }
    if (part.type === "reasoning" && typeof part.reasoning === "string") {
      if (!containsEncryptedReasoning(part.reasoning)) {
        parts.push(part.reasoning);
      }
    }
  }
  return parts;
}

export function stringifyForSummary(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (err) {
    // Unserializable tool payload in the compaction summary: use its string form.
    logger.debug("orchestrator", "compaction summary stringify failed — using String()", {
      error: err instanceof Error ? err.message : String(err),
    });
    return String(value);
  }
}

function truncateForSummary(text: string, maxChars = TOOL_RESULT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  // Keep head + tail. Errors, exit codes, and summaries usually live at the end of long
  // tool outputs; head-only truncation routinely drops the most diagnostic lines.
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headChars)}\n\n[... ${omitted} more characters truncated ...]\n\n${text.slice(-tailChars)}`;
}

export function extractUserContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
      continue;
    }
    if (part.type === "image") {
      parts.push("[Image]");
      continue;
    }
    if (part.type === "file") {
      const filename = typeof part.filename === "string" ? part.filename : null;
      parts.push(filename ? `[File: ${filename}]` : "[File]");
    }
  }
  return parts.join("\n");
}

function extractAssistantText(content: unknown): string {
  return getTextParts(content).join("\n");
}

function extractToolCallText(content: unknown): string[] {
  if (!Array.isArray(content)) return [];

  const toolCalls: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "tool-call") continue;
    const toolName = typeof part.toolName === "string" ? part.toolName : "tool";
    const input = isRecord(part.input) ? part.input : {};
    const args = Object.entries(input)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(", ");
    toolCalls.push(`${toolName}(${args})`);
  }
  return toolCalls;
}

function extractToolResultText(content: unknown): string[] {
  if (!Array.isArray(content)) return [];

  const toolResults: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "tool-result") continue;
    toolResults.push(truncateForSummary(stringifyForSummary(part.output)));
  }
  return toolResults;
}

function messageToString(message: ModelMessage): string {
  switch (message.role) {
    case "user":
      return extractUserContent(message.content);
    case "assistant": {
      const text = extractAssistantText(message.content);
      const toolCalls = extractToolCallText(message.content).join("; ");
      return toolCalls ? `${text}\n${toolCalls}` : text;
    }
    case "tool":
      return extractToolResultText(message.content).join("\n");
    case "system":
      return typeof message.content === "string" ? message.content : getTextParts(message.content).join("\n");
    default:
      return stringifyForSummary((message as { content?: unknown }).content);
  }
}

export function serializeConversation(messages: readonly ModelMessage[]): string {
  const parts: string[] = [];

  for (const message of messages) {
    if (isCompactionSummaryMessage(message)) {
      const summary = getCompactionSummaryText(message);
      if (summary) {
        parts.push(`[Previous summary]: ${summary}`);
      }
      continue;
    }

    if (message.role === "user") {
      const content = extractUserContent(message.content).trim();
      if (content) parts.push(`[User]: ${content}`);
      continue;
    }

    if (message.role === "assistant") {
      const text = extractAssistantText(message.content).trim();
      const toolCalls = extractToolCallText(message.content);
      if (text) parts.push(`[Assistant response]: ${text}`);
      if (toolCalls.length > 0) parts.push(`[Tool call]: ${toolCalls.join("; ")}`);
      continue;
    }

    if (message.role === "tool") {
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!isRecord(part)) continue;
          const r = part as Record<string, unknown>;
          if (r.type !== "tool-result") continue;
          const toolName = typeof r.toolName === "string" ? r.toolName : "unknown";
          const result = truncateForSummary(stringifyForSummary(r.output));
          if (result.trim()) parts.push(`[Tool result from ${toolName}]: ${result}`);
        }
      } else {
        // Fallback for string content
        const text = String(message.content).trim();
        if (text) parts.push(`[Tool result]: ${text}`);
      }
      continue;
    }

    if (message.role === "system") {
      const content =
        typeof message.content === "string" ? message.content.trim() : getTextParts(message.content).join("\n").trim();
      if (content) parts.push(`[System]: ${content}`);
    }
  }

  return parts.join("\n\n");
}
