/**
 * Index one message row in `session_history_fts` (the session-history full-text index). Both the
 * turn-end writer (`appendMessages`) and the write-ahead writer (`persistMessageWriteAhead`) call it
 * with the row's raw `message_json`.
 */
import { logger } from "../utils/logger.js";
import type { SQLiteDatabase } from "./db";

export function indexMessageInFts(
  db: SQLiteDatabase,
  sessionId: string,
  seq: number,
  role: string,
  messageJsonStr: string,
): void {
  db.prepare(`DELETE FROM session_history_fts WHERE session_id = ? AND seq = ?`).run(sessionId, seq);

  let message: any;
  try {
    message = JSON.parse(messageJsonStr);
  } catch (err) {
    logger.error("storage", `[transcript] Failed to parse message JSON for FTS indexing: ${(err as Error).message}`, {
      sessionId,
      seq,
      role,
    });
    return;
  }

  let content = "";
  let toolName = "";
  let toolArgs = "";
  let toolOutput = "";

  const msgContent = message.content;
  if (typeof msgContent === "string") {
    content = msgContent;
  } else if (Array.isArray(msgContent)) {
    const textParts: string[] = [];
    const toolNames: string[] = [];
    const argParts: string[] = [];
    const outputParts: string[] = [];

    for (const part of msgContent) {
      if (part && typeof part === "object") {
        if (part.type === "text" && typeof part.text === "string") {
          textParts.push(part.text);
        } else if (part.type === "tool-call" && typeof part.toolName === "string") {
          toolNames.push(part.toolName);
          if (part.input !== undefined) {
            argParts.push(typeof part.input === "string" ? part.input : JSON.stringify(part.input));
          }
        } else if (part.type === "tool-result" && typeof part.toolName === "string") {
          toolNames.push(part.toolName);
          if (part.output !== undefined) {
            outputParts.push(typeof part.output === "string" ? part.output : JSON.stringify(part.output));
          }
        }
      }
    }
    content = textParts.join("\n").trim();
    toolName = toolNames.join(", ").trim();
    toolArgs = argParts.join("\n").trim();
    toolOutput = outputParts.join("\n").trim();
  }

  try {
    db.prepare(`
      INSERT INTO session_history_fts (session_id, seq, role, tool_name, content, tool_args, tool_output)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(sessionId, seq, role, toolName || null, content || null, toolArgs || null, toolOutput || null);
  } catch (err) {
    logger.error("storage", `[transcript] Failed to execute FTS indexing query: ${(err as Error).message}`, {
      sessionId,
      seq,
      role,
    });
    throw err;
  }
}
