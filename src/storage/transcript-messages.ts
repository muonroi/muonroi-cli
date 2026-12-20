/**
 * Append a turn's finished messages to a session: one `messages` row per message (upserting a
 * write-ahead row), its tool_calls / tool_results rows and its FTS entry, plus the next-seq
 * allocation those rows use.
 */
import type { ModelMessage } from "ai";
import { isCompactedToolOutput, isCompactorElisionMarker } from "../orchestrator/subagent-compactor.js";
import { getDatabase, withTransaction } from "./db";
import { extractToolResultFromOutput, getOutputKind, isOutputSuccess } from "./tool-results";
import { indexMessageInFts } from "./transcript-fts-index.js";

interface StoredToolCallRow {
  id: number;
  tool_call_id: string;
  tool_name: string;
  args_json: string;
}

export function getNextMessageSequence(sessionId: string): number {
  return getNextSequence(getDatabase(), sessionId);
}

export function appendMessages(sessionId: string, messages: ModelMessage[]): number[] {
  if (messages.length === 0) return [];

  const insertedSeqs: number[] = [];
  withTransaction((db) => {
    const nextSeq = getNextSequence(db, sessionId);
    // Phase A5 — `INSERT OR REPLACE` so a pre-existing write-ahead row
    // (status='pending', placeholder message_json) is finalized atomically
    // with `status='completed'` and the full message_json. Pre-A5 callers
    // hit this path identically: there is no pending row so the IGNORE
    // branch is unused and the INSERT wins.
    const insertMessage = db.prepare(`
      INSERT INTO messages (session_id, seq, role, message_json, created_at, status)
      VALUES (?, ?, ?, ?, ?, 'completed')
      ON CONFLICT(session_id, seq) DO UPDATE SET
        role = excluded.role,
        message_json = excluded.message_json,
        status = 'completed'
    `);
    const insertToolCall = db.prepare(`
      INSERT OR IGNORE INTO tool_calls (
        session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateToolCall = db.prepare(`
      UPDATE tool_calls
      SET tool_name = ?, args_json = ?, status = ?, completed_at = ?
      WHERE session_id = ? AND tool_call_id = ?
    `);
    const selectToolCall = db.prepare(`
      SELECT id, tool_call_id, tool_name, args_json
      FROM tool_calls
      WHERE session_id = ? AND tool_call_id = ?
    `);
    const insertToolResult = db.prepare(`
      INSERT INTO tool_results (tool_call_row_id, output_kind, output_json, success, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    // This path is AUTHORITATIVE over persistToolResultWriteAhead's row: it has
    // the final payload. Clear first so a write-ahead + a final do not both land
    // (loadStoredToolResults would keep only the last anyway, but forensics and
    // row counts must not silently double).
    const deleteToolResults = db.prepare(`DELETE FROM tool_results WHERE tool_call_row_id = ?`);
    const hasToolResult = db.prepare(`SELECT 1 FROM tool_results WHERE tool_call_row_id = ? LIMIT 1`);
    const updateSession = db.prepare(`
      UPDATE sessions
      SET updated_at = ?
      WHERE id = ?
    `);

    messages.forEach((message, index) => {
      const seq = nextSeq + index;
      const createdAt = new Date().toISOString();
      insertedSeqs.push(seq);
      insertMessage.run(sessionId, seq, message.role, JSON.stringify(message), createdAt);
      indexMessageInFts(db, sessionId, seq, message.role, JSON.stringify(message));

      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type !== "tool-call") continue;
          insertToolCall.run(
            sessionId,
            seq,
            part.toolCallId,
            part.toolName,
            JSON.stringify(part.input ?? {}),
            "completed",
            createdAt,
            createdAt,
          );
          // Compacted model history is a view, not a replacement for captured evidence.
          const captured = isCompactorElisionMarker(part.input)
            ? (selectToolCall.get(sessionId, part.toolCallId) as StoredToolCallRow | undefined)
            : undefined;
          updateToolCall.run(
            captured?.tool_name ?? part.toolName,
            captured?.args_json ?? JSON.stringify(part.input ?? {}),
            "completed",
            createdAt,
            sessionId,
            part.toolCallId,
          );
        }
      }

      if (message.role === "tool" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type !== "tool-result") continue;
          let toolCall = selectToolCall.get(sessionId, part.toolCallId) as StoredToolCallRow | undefined;
          if (!toolCall) {
            insertToolCall.run(sessionId, seq, part.toolCallId, part.toolName, "{}", "completed", createdAt, createdAt);
            toolCall = selectToolCall.get(sessionId, part.toolCallId) as StoredToolCallRow | undefined;
          }
          if (!toolCall) continue;

          if (isCompactedToolOutput(part.output) && hasToolResult.get(toolCall.id)) continue;

          const extracted = extractToolResultFromOutput(part.output);
          deleteToolResults.run(toolCall.id);
          insertToolResult.run(
            toolCall.id,
            getOutputKind(part.output),
            JSON.stringify(extracted ?? part.output),
            extracted ? Number(extracted.success) : Number(isOutputSuccess(part.output)),
            createdAt,
          );
        }
      }
    });

    updateSession.run(new Date().toISOString(), sessionId);
  });

  return insertedSeqs;
}

export function appendSystemMessage(sessionId: string, content: string): number | null {
  return appendMessages(sessionId, [{ role: "system", content }])[0] ?? null;
}

function getNextSequence(db: ReturnType<typeof getDatabase>, sessionId: string): number {
  const row = db
    .prepare(`
    SELECT COALESCE(MAX(seq), 0) AS max_seq
    FROM messages
    WHERE session_id = ?
  `)
    .get(sessionId) as { max_seq: number } | undefined;

  return (row?.max_seq ?? 0) + 1;
}
