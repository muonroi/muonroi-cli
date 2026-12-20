/**
 * A session's compaction rows: append (with the optional retained working set), attach the
 * budget pass's shrink spec, revert the newest, and read the newest back as a PersistedCompaction.
 */
import { isPersistedShrinkSpec, type PersistedShrinkSpec } from "../orchestrator/compaction-budget";
import { logger } from "../utils/logger.js";
import { getDatabase, withTransaction } from "./db";
import { appendSystemMessage } from "./transcript-messages.js";
import type { PersistedCompaction } from "./transcript-view";

interface CompactionRow {
  session_id: string;
  first_kept_seq: number;
  summary: string;
  tokens_before: number;
  created_at: string;
  shrink_json?: string | null;
}

function parseShrinkSpec(row: CompactionRow): PersistedShrinkSpec | undefined {
  if (!row.shrink_json) return undefined;
  try {
    const parsed: unknown = JSON.parse(row.shrink_json);
    if (isPersistedShrinkSpec(parsed)) return parsed;
    logger.warn("storage", "Ignoring malformed compaction shrink spec; history loads unshrunk", {
      sessionId: row.session_id,
      createdAt: row.created_at,
    });
  } catch (err) {
    logger.warn("storage", "Ignoring unparseable compaction shrink spec; history loads unshrunk", {
      sessionId: row.session_id,
      createdAt: row.created_at,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return undefined;
}

function toPersistedCompaction(row: CompactionRow | undefined): PersistedCompaction | null {
  if (!row) return null;
  const shrink = parseShrinkSpec(row);
  return {
    firstKeptSeq: row.first_kept_seq,
    summary: row.summary,
    tokensBefore: row.tokens_before,
    createdAt: new Date(row.created_at),
    ...(shrink ? { shrink } : {}),
  };
}

export function loadLatestCompaction(sessionId: string): PersistedCompaction | null {
  const row = getDatabase()
    .prepare(`
    SELECT session_id, first_kept_seq, summary, tokens_before, created_at, shrink_json
    FROM compactions
    WHERE session_id = ?
    ORDER BY id DESC
    LIMIT 1
  `)
    .get(sessionId) as CompactionRow | undefined;

  return toPersistedCompaction(row);
}

export function appendCompaction(
  sessionId: string,
  firstKeptSeq: number,
  summary: string,
  tokensBefore: number,
  retainedContext?: string,
): void {
  withTransaction((db) => {
    db.prepare(`
      INSERT INTO compactions (session_id, first_kept_seq, summary, tokens_before, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessionId, firstKeptSeq, summary, tokensBefore, new Date().toISOString());

    db.prepare(`
      UPDATE sessions
      SET updated_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), sessionId);
    // Commit the host-selected working set with the compaction, not only in live memory.
    if (retainedContext) appendSystemMessage(sessionId, retainedContext);
  });
}

/**
 * Attach the host budget pass's retained-set spec to the newest compaction row
 * so a reload rebuilds the same bounded history (see PersistedShrinkSpec). The
 * canonical message rows are not touched.
 */
export function setLatestCompactionShrink(sessionId: string, spec: PersistedShrinkSpec): void {
  withTransaction((db) => {
    db.prepare(`
      UPDATE compactions
      SET shrink_json = ?
      WHERE session_id = ?
      AND id = (SELECT MAX(id) FROM compactions WHERE session_id = ?)
    `).run(JSON.stringify(spec), sessionId, sessionId);
  });
}

export function revertLatestCompaction(sessionId: string): void {
  withTransaction((db) => {
    db.prepare(`
      DELETE FROM compactions 
      WHERE session_id = ? 
      AND id = (SELECT MAX(id) FROM compactions WHERE session_id = ?)
    `).run(sessionId, sessionId);

    db.prepare(`
      UPDATE sessions
      SET updated_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), sessionId);
  });
}
