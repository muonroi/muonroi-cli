/**
 * One job: summarise the live conversation — its text size, the last few turns, how many
 * file-changing calls it made, the recent text a side question sees. Pure functions over the
 * message list. Moved from orchestrator.ts (Agent split phase 4); the declared substitution is
 * `this.conversation.view()` / `.length` -> `messages` / `messages.length`.
 */

import type { ModelMessage } from "ai";

export function estimateConversationChars(messages: ReadonlyArray<ModelMessage>): number {
  let count = 0;
  for (const m of messages) {
    if (typeof m.content === "string") {
      count += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "text" && p.text) {
          count += p.text.length;
        }
      }
    }
  }
  return count;
}

export function buildRecentTurnsSummary(messages: ReadonlyArray<ModelMessage>): string | null {
  if (messages.length < 2) return null;
  const recent = messages.slice(-6);
  const parts: string[] = [];
  for (const msg of recent) {
    if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") continue;

    let text = "";
    if (msg.role === "tool") {
      text = Array.isArray(msg.content)
        ? msg.content.map((p: any) => (typeof p.result === "string" ? p.result : JSON.stringify(p.result))).join(" ")
        : typeof msg.content === "string"
          ? msg.content
          : JSON.stringify(msg.content);
    } else {
      text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p: { type: string }) => p.type === "text")
                .map((p: { type: string; text?: string }) => p.text ?? "")
                .join("")
            : "";
    }

    if (!text) continue;
    const snippet = text.length > 300 ? `${text.slice(0, 297)}...` : text;
    parts.push(`[${msg.role}]: ${snippet.replace(/\n/g, " ")}`);
  }
  return parts.length > 0 ? parts.join(" | ") : null;
}

export function countFilesTouched(messages: ReadonlyArray<ModelMessage>): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if ((part as { type: string }).type === "tool-call") {
        const tc = part as { type: string; toolName?: string; args?: Record<string, unknown> };
        if (tc.toolName === "write_file" || tc.toolName === "edit_file" || tc.toolName === "bash") count++;
      }
    }
  }
  return count;
}

export function sideQuestionContext(messages: ReadonlyArray<ModelMessage>): string {
  const contextParts: string[] = [];
  let charBudget = 2000;
  for (let i = messages.length - 1; i >= 0 && charBudget > 0; i--) {
    const msg = messages[i];
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .filter((p: { type: string }) => p.type === "text")
              .map((p: { type: string; text?: string }) => p.text ?? "")
              .join("")
          : "";
    if (!text) continue;
    const snippet = text.length > 400 ? `${text.slice(0, 400)}…` : text;
    contextParts.unshift(`[${msg.role}]: ${snippet}`);
    charBudget -= snippet.length;
  }
  return contextParts.join("\n\n");
}
