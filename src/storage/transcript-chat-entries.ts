/**
 * Render a session chain into the ChatEntry timeline the TUI and `/export` show: the display view
 * of every session (unshrunk), with sub-session duplicates, internal markers and helper output
 * folded away, stored tool results joined in, and errored response-tool answers recovered.
 */
import type { ModelMessage } from "ai";
import { getCompactionSummaryText } from "../orchestrator/compaction";
import { WORKING_CONTEXT_TAG } from "../orchestrator/working-context.js";
import { getResponseTaskType, isResponseTool } from "../pil/response-tools";
import type { ChatEntry, ToolCall, ToolResult } from "../types/index";
import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";
import { getSessionChain } from "./session-chain.js";
import { extractToolResultFromOutput, isOutputSuccess } from "./tool-results";
import { loadLatestCompaction } from "./transcript-compactions.js";
import { loadMessageRows, parseMessageRowsSafely, sanitizeToolCallPairing } from "./transcript-rows.js";
import { buildEffectiveTranscript } from "./transcript-view";

interface StoredToolResultRow {
  tool_call_id: string;
  output_json: string;
}

interface EffectiveMessageRecord {
  message: ModelMessage;
  seq: number | null;
  timestamp: Date;
}

/**
 * System messages with these prefixes are internal context markers used by
 * the council layer for follow-up rehydration. They MUST NOT render in the
 * TUI or chat export — they leak structured JSON / raw transcripts to the
 * user and bloat exports. Council still relies on them being persisted; only
 * the rendered view filters them out.
 */
const INTERNAL_COUNCIL_MARKER_PREFIXES = [
  `${WORKING_CONTEXT_TAG}\n`,
  "[Debate Transcript]",
  "[Council Round ",
  "[Council Outcome]",
  "[Council Memory]",
  "[Council Tool Trace]",
  "[NEEDS HUMAN REVIEW]",
] as const;

function isInternalCouncilMarker(content: string): boolean {
  const head = content.trimStart();
  return INTERNAL_COUNCIL_MARKER_PREFIXES.some((p) => head.startsWith(p));
}

function buildEffectiveMessageRecords(sessionId: string): EffectiveMessageRecord[] {
  const rows = loadMessageRows(sessionId);
  const { messages, seqs, timestamps } = parseMessageRowsSafely(rows);
  // Display surface: show the canonical suffix, not the model-facing shrunk view.
  const transcript = sanitizeToolCallPairing(
    buildEffectiveTranscript(messages, seqs, timestamps, loadLatestCompaction(sessionId), { applyShrink: false }),
  );

  return transcript.messages.map((message, index) => ({
    message,
    seq: transcript.seqs[index],
    timestamp: transcript.timestamps[index],
  }));
}

export function buildChatEntries(sessionId: string): ChatEntry[] {
  const chain = getSessionChain(sessionId);
  logger.debug("storage", "Building chat entries from session chain", { sessionId, chainLength: chain.length });
  const toolResults = new Map<string, ToolResult>();

  for (const sid of chain) {
    const results = loadStoredToolResults(sid);
    for (const [k, v] of results) {
      toolResults.set(k, v);
    }
  }

  // Load parent/child session metadata to reconcile user prompt timestamps across rotation/sub-session boundaries
  const db = getDatabase();
  const sessionMeta = new Map<string, { parent_session_id: string | null; created_at: string }>();
  try {
    if (chain.length > 1) {
      const placeholders = chain.map(() => "?").join(",");
      const rows = db
        .prepare(`SELECT id, parent_session_id, created_at FROM sessions WHERE id IN (${placeholders})`)
        .all(...chain) as Array<{ id: string; parent_session_id: string | null; created_at: string }>;
      for (const r of rows) {
        sessionMeta.set(r.id, { parent_session_id: r.parent_session_id, created_at: r.created_at });
      }
    }
  } catch (err) {
    logger.error("storage", "Failed to load session metadata for chain in buildChatEntries", { error: err });
  }

  // One read per session in the chain — the prompt/answer reconciliation below
  // and the render walk both need every session's records.
  const recordsBySession = new Map<string, EffectiveMessageRecord[]>();
  for (const sid of chain) {
    recordsBySession.set(sid, buildEffectiveMessageRecords(sid));
  }

  // Map each child sub-session's initial user prompt to its creation timestamp
  const childPrompts = new Map<string, Date>();
  for (let i = 1; i < chain.length; i++) {
    const sid = chain[i];
    const meta = sessionMeta.get(sid);
    if (meta && meta.parent_session_id) {
      const records = recordsBySession.get(sid) ?? [];
      const firstUser = records.find((r) => r.message.role === "user");
      if (firstUser) {
        const content = renderUserContent(firstUser.message.content);
        if (content) {
          childPrompts.set(content, new Date(meta.created_at));
        }
      }
    }
  }

  // When a sub-session finishes, the orchestrator absorbs its LAST assistant
  // message into the PARENT (salvageSubSessionOutput + appendCompletedTurn,
  // orchestrator.ts) so the parent keeps context continuity. That content is
  // therefore persisted in BOTH sessions, and the chain walk below would render
  // the final answer twice. Keep the parent's copy — it sits in the timeline
  // where the user actually asked — and drop the child's, mirroring how the
  // child's duplicated user prompt is handled above.
  const absorbedByChild = new Map<string, string>();
  const reviewedHelpers = new Set<string>();
  for (let i = 1; i < chain.length; i++) {
    const sid = chain[i];
    const parentId = sessionMeta.get(sid)?.parent_session_id;
    if (!parentId) continue;
    const parentRecords = recordsBySession.get(parentId);
    if (!parentRecords) continue;
    if (
      sid !== sessionId &&
      parentRecords.some(
        (r) =>
          r.message.role === "system" &&
          typeof r.message.content === "string" &&
          r.message.content.startsWith(`[Helper receipt: ${sid}]`),
      )
    ) {
      reviewedHelpers.add(sid);
    }
    const text = lastAssistantText(recordsBySession.get(sid) ?? []);
    if (text && parentRecords.some((r) => r.message.role === "assistant" && assistantText(r.message) === text)) {
      absorbedByChild.set(sid, text);
    }
  }

  const callMap = new Map<string, ToolCall>();
  const entries: ChatEntry[] = [];
  const renderedResponseCallIds = new Set<string>();
  let lastTimestamp: Date | undefined;

  for (let i = 0; i < chain.length; i++) {
    const sid = chain[i];
    const records = recordsBySession.get(sid) ?? [];
    const isChildSession = i > 0;
    // Only the single message the parent absorbed is dropped, so a child that
    // legitimately repeats itself still renders its other turns.
    let absorbedPending = absorbedByChild.get(sid);

    for (let j = 0; j < records.length; j++) {
      const { message, timestamp } = records[j];
      lastTimestamp = timestamp;

      if (message.role === "user") {
        const content = renderUserContent(message.content);
        if (isChildSession && childPrompts.has(content)) {
          // Skip B's user message because it's a duplicate of A's user message
          continue;
        }
        if (content) {
          entries.push({
            type: "user",
            content,
            timestamp,
            ...(message.providerOptions?.muonroi?.internalActivity === true ? { internal: true } : {}),
          });
        }
        continue;
      }

      if (message.role === "system") {
        const summaryText = getCompactionSummaryText(message);
        if (isChildSession && j === 0 && summaryText !== null) {
          // Skip the first message in a child session if it's the parent compaction summary
          // to keep the visual timeline clean, since the user already sees the parent history.
          continue;
        }
        const content = summaryText ?? (typeof message.content === "string" ? message.content.trim() : "");
        if (content && !isInternalCouncilMarker(content) && !content.startsWith("[Helper receipt:")) {
          entries.push(
            summaryText !== null
              ? {
                  type: "assistant",
                  content,
                  timestamp,
                  internal: true,
                  sourceLabel: "⋯ context checkpoint (auto-compacted)",
                }
              : { type: "assistant", content, timestamp, internal: true },
          );
        }
        continue;
      }

      if (message.role === "assistant") {
        // Call first regardless: it registers this message's tool-calls in
        // callMap, which the tool-result branch below needs even when the
        // message itself is skipped as an absorbed duplicate.
        const text = renderAssistantContent(message.content, callMap);
        if (text) {
          if (reviewedHelpers.has(sid)) continue;
          if (absorbedPending !== undefined && text === absorbedPending) {
            absorbedPending = undefined;
            continue;
          }
          entries.push({ type: "assistant", content: text, timestamp });
        }
        continue;
      }

      if (message.role === "tool" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type !== "tool-result") continue;
          if (isResponseTool(part.toolName)) {
            if (reviewedHelpers.has(sid)) continue;
            renderedResponseCallIds.add(part.toolCallId);
            const rawOutput = part.output as unknown;
            const unwrapped =
              rawOutput && typeof rawOutput === "object" && (rawOutput as { type?: string }).type === "json"
                ? ((rawOutput as { value?: unknown }).value ?? {})
                : (rawOutput ?? {});
            entries.push({
              type: "structured_response",
              content: "",
              timestamp,
              structuredResponse: {
                taskType: getResponseTaskType(part.toolName) ?? part.toolName,
                data: unwrapped as Record<string, unknown>,
              },
            });
            continue;
          }
          const toolCall = callMap.get(part.toolCallId) ?? toFallbackToolCall(part.toolCallId, part.toolName);
          const toolResult = toolResults.get(part.toolCallId) ??
            extractToolResultFromOutput(part.output) ?? {
              success: isOutputSuccess(part.output),
              output: JSON.stringify(part.output),
            };
          entries.push({
            type: "tool_result",
            content: toolResult.success ? toolResult.output || "Success" : toolResult.error || "Error",
            timestamp,
            toolCall,
            toolResult,
          });
        }
      }
    }
  }

  // Recover response-tool answers that were CALLED but never produced a
  // tool-result row (execution ERRORED). The payload lives in the call args.
  // Without this, a respond_* that errored after the council debate is dropped
  // on finalize and only the last debate round stays visible.
  for (const [callId, call] of callMap) {
    if (renderedResponseCallIds.has(callId)) continue;
    if (!isResponseTool(call.function.name)) continue;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
    } catch {
      // Args unparseable — nothing to recover for this call.
      continue;
    }
    entries.push({
      type: "structured_response",
      content: "",
      timestamp: lastTimestamp ?? new Date(),
      structuredResponse: {
        taskType: getResponseTaskType(call.function.name) ?? call.function.name,
        data,
      },
    });
  }

  // Adjust parent user message timestamps to match their corresponding child session creation time
  for (const entry of entries) {
    if (entry.type === "user") {
      const content = entry.content.trim();
      const childTime = childPrompts.get(content);
      if (childTime) {
        entry.timestamp = childTime;
      }
    }
  }

  // Sort entries chronologically by timestamp (stable sort)
  entries.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

  logger.debug("storage", "Built chat entries successfully", { sessionId, count: entries.length });
  return entries;
}

/** Rendered text of an assistant message, with no callMap side effect. */
function assistantText(message: ModelMessage): string {
  return renderAssistantContent(message.content, new Map<string, ToolCall>());
}

/**
 * Text of the session's LAST assistant message — the one the sub-session
 * absorption path hands to the parent. Empty when that message carried only
 * tool-calls (nothing renders, so nothing can duplicate).
 */
function lastAssistantText(records: EffectiveMessageRecord[]): string {
  for (let i = records.length - 1; i >= 0; i--) {
    const message = records[i].message;
    if (message.role === "assistant") return assistantText(message);
  }
  return "";
}

function renderUserContent(content: ModelMessage["content"]): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  return content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "image") return "[Image]";
      if (part.type === "file") return part.filename ? `[File: ${part.filename}]` : "[File]";
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function renderAssistantContent(content: ModelMessage["content"], callMap: Map<string, ToolCall>): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  const textParts: string[] = [];
  for (const part of content) {
    if (part.type === "text") {
      textParts.push(part.text);
      continue;
    }

    if (part.type === "tool-call") {
      callMap.set(part.toolCallId, {
        id: part.toolCallId,
        type: "function",
        function: {
          name: part.toolName,
          arguments: JSON.stringify(part.input ?? {}),
        },
      });
    }
  }

  return textParts.join("").trim();
}

function loadStoredToolResults(sessionId: string): Map<string, ToolResult> {
  const rows = getDatabase()
    .prepare(`
    SELECT tc.tool_call_id, tr.output_json
    FROM tool_results tr
    JOIN tool_calls tc ON tc.id = tr.tool_call_row_id
    WHERE tc.session_id = ?
    ORDER BY tr.id ASC
  `)
    .all(sessionId) as StoredToolResultRow[];

  return new Map(rows.map((row) => [row.tool_call_id, JSON.parse(row.output_json) as ToolResult]));
}

function toFallbackToolCall(toolCallId: string, toolName: string): ToolCall {
  return {
    id: toolCallId,
    type: "function",
    function: {
      name: toolName,
      arguments: "{}",
    },
  };
}
