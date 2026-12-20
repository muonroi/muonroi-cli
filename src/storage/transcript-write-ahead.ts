/**
 * Write-ahead lifecycle of in-flight rows: a message or tool_call row is written `pending` before
 * the turn settles and is driven to `completed`, `errored` or (after a process death) `aborted`.
 * Every function is fail-open: it logs and never throws into the orchestrator hot path.
 */
import { logger, redactSecrets } from "../utils/logger.js";
import { getDatabase } from "./db";
import { indexMessageInFts } from "./transcript-fts-index.js";

/**
 * Phase A4 — Write-ahead persistence for tool_calls.
 *
 * The orchestrator's streamText loop sees a `tool-call` part *before* the
 * assistant message is finalized. If the stream throws between this point
 * and `appendCompletedTurn(...)`, the row that the post-stream
 * `appendMessages(...)` path would have written never materializes — and
 * `usage forensics <prefix>` has no record of what input the model passed.
 *
 * This helper writes a `pending` row immediately. The downstream
 * `appendMessages(...)` path uses `INSERT OR IGNORE` + `UPDATE` keyed on
 * `(session_id, tool_call_id)`, so the same row is finalized to `completed`
 * once the turn settles. On mid-stream failure the row stays as `pending`,
 * giving forensics + recovery a recoverable trail.
 *
 * `messageSeq` is the predicted assistant seq (typically
 * `getNextMessageSequence(sessionId) + 1` if the user message is also being
 * inserted as part of the same turn). It is corrected by the post-stream
 * UPDATE if the prediction was off.
 */
export function persistToolCallWriteAhead(
  sessionId: string,
  messageSeq: number,
  toolCallId: string,
  toolName: string,
  argsJson: string,
): void {
  const now = new Date().toISOString();
  try {
    getDatabase()
      .prepare(`
        INSERT OR IGNORE INTO tool_calls (
          session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)
      `)
      .run(sessionId, messageSeq, toolCallId, toolName, argsJson, now);
  } catch (err) {
    logger.error("storage", `[transcript] persistToolCallWriteAhead failed: ${(err as Error).message}`, {
      sessionId,
      messageSeq,
      toolCallId,
      toolName,
    });
  }
}

/**
 * Phase A4 — Mark a write-ahead tool_call row as `errored` when the AI SDK
 * surfaces a `tool-error` stream part (tool execution threw/aborted before
 * a tool-result was emitted). The post-stream `appendMessages(...)` path
 * does NOT see tool-error parts in the assistant message content, so without
 * this update the row would stay `pending` forever.
 */
/**
 * Phase A5 — Write-ahead persistence for `messages`.
 *
 * Mirrors {@link persistToolCallWriteAhead} for the assistant/user row that
 * `streamText` will accumulate. The orchestrator's `onStepFinish` callback
 * fires `recordUsage` while the stream is in-flight; without a pre-existing
 * row, `lastPersistedSeq(conversation.seqs())` returns the previous turn's seq
 * (or NULL for the first turn → exactly the anomaly forensics surfaces).
 *
 * Strategy:
 *   1. Caller computes the next seq via `getNextMessageSequence(sessionId)`.
 *   2. Caller invokes this helper before appending the message to the
 *      Agent's ConversationState and BEFORE calling streamText.
 *   3. Caller appends the message WITH that seq (`conversation.append(m, seq)`)
 *      so subsequent `recordUsage` calls resolve `message_seq` to a non-NULL value.
 *   4. After the turn settles, `appendMessages(...)` upserts the same row
 *      via `ON CONFLICT(session_id, seq) DO UPDATE` — finalizing
 *      `status='completed'` and overwriting the placeholder `message_json`.
 *
 * `message_json` is initially a placeholder so the column's NOT NULL
 * constraint is satisfied; the post-stream UPDATE overwrites it.
 *
 * Fail-open: callers are inside the orchestrator hot path, so a SQL
 * exception here MUST NOT propagate. Returns whether THIS call inserted the
 * row. `INSERT OR IGNORE` changing nothing (another writer already holds that
 * seq) is `false` too: the seq names someone else's row.
 * On `false` the caller MUST drop the seq, so the post-stream
 * `appendCompletedTurn(...)` inserts the message itself; keeping the seq
 * makes it assume the row exists and persist only the reply.
 */
export function persistMessageWriteAhead(sessionId: string, seq: number, role: string, messageJson: string): boolean {
  const now = new Date().toISOString();
  let inserted = false;
  try {
    const db = getDatabase();
    const result = db
      .prepare(`
        INSERT OR IGNORE INTO messages (
          session_id, seq, role, message_json, created_at, status
        ) VALUES (?, ?, ?, ?, ?, 'pending')
      `)
      .run(sessionId, seq, role, messageJson, now) as { changes?: number } | undefined;
    // Only an explicit `changes === 0` counts as ignored. A driver that returns no
    // result object fails open (treated as inserted): it cannot tell us, and that is
    // exactly the behaviour before this check existed. bun:sqlite and the vitest
    // driver both report `changes` (conversation-seq-ownership.test.ts proves the
    // false path on a real table); only the fake db in message-write-ahead.test.ts
    // returns undefined.
    if (result?.changes === 0) {
      logger.warn("storage", "[transcript] persistMessageWriteAhead: seq already taken; caller inserts the row later", {
        sessionId,
        seq,
        role,
      });
      return false;
    }
    inserted = true;
    indexMessageInFts(db, sessionId, seq, role, messageJson);
  } catch (err) {
    logger.error("storage", `[transcript] persistMessageWriteAhead failed: ${(err as Error).message}`, {
      sessionId,
      seq,
      role,
      rowInserted: inserted,
    });
  }
  return inserted;
}

/**
 * Phase A5 — Finalize a write-ahead message row from `status='pending'`
 * to `status='completed'`. Called by `appendCompletedTurn(...)` after the
 * stream settles successfully. The row's `message_json` already contains
 * the final payload (written by `persistMessageWriteAhead(...)`), so this
 * is a cheap status flip.
 */
export function markMessageCompleted(sessionId: string, seq: number): void {
  try {
    getDatabase()
      .prepare(`
        UPDATE messages
        SET status = 'completed'
        WHERE session_id = ? AND seq = ? AND status = 'pending'
      `)
      .run(sessionId, seq);
  } catch (err) {
    logger.error("storage", `[transcript] markMessageCompleted failed: ${(err as Error).message}`, { sessionId, seq });
  }
}

/**
 * Phase A5 — Mark a write-ahead message row as `errored` when the stream
 * throws between `persistMessageWriteAhead(...)` and the post-stream
 * `appendMessages(...)` finalize step.
 *
 * Without this, a crashed turn would leave the row stuck at `pending`
 * forever, indistinguishable from "stream still in-flight" in forensics.
 */
export function markMessageErrored(sessionId: string, seq: number): void {
  try {
    getDatabase()
      .prepare(`
        UPDATE messages
        SET status = 'errored'
        WHERE session_id = ? AND seq = ? AND status = 'pending'
      `)
      .run(sessionId, seq);
  } catch (err) {
    logger.error("storage", `[transcript] markMessageErrored failed: ${(err as Error).message}`, { sessionId, seq });
  }
}

/**
 * Same as {@link markMessageErrored} but resolves the seq itself: flips THIS
 * session's newest still-`pending` row to `errored` and returns the seq it
 * touched (null when there was nothing pending).
 *
 * Exists for turn-terminating paths that live OUTSIDE the message processor and
 * therefore never saw `userWriteAheadSeq` — specifically the top-level turn
 * watchdog in `orchestrator.ts`. Session 1096fc59144c (glm-4.7) died there twice
 * and left both user rows stuck at `pending`, so forensics could not tell
 * "watchdog killed it" from "stream still in flight".
 *
 * Safe against a racing finalize: the `status = 'pending'` predicate means a row
 * the processor already flipped to `completed` is left alone, so calling this
 * unconditionally on a watchdog fire cannot clobber a salvaged turn.
 */
export function markLatestPendingMessageErrored(sessionId: string): number | null {
  try {
    const row = getDatabase()
      .prepare(`
        SELECT seq FROM messages
        WHERE session_id = ? AND status = 'pending'
        ORDER BY seq DESC
        LIMIT 1
      `)
      .get(sessionId) as { seq: number } | undefined;
    if (!row) return null;
    markMessageErrored(sessionId, row.seq);
    return row.seq;
  } catch (err) {
    logger.error("storage", `[transcript] markLatestPendingMessageErrored failed: ${(err as Error).message}`, {
      sessionId,
    });
    return null;
  }
}

/**
 * Mark write-ahead rows orphaned by an earlier process kill (Ctrl+C, OOM,
 * `taskkill /F`) as `aborted` instead of leaving them `pending` forever.
 *
 * Triggered by SessionStore.openSession() so a fresh launch cleans up after
 * the previous run that died mid-turn. Only rows older than `staleAfterMs`
 * are touched — leaving a 5-minute safety margin so a concurrently-running
 * muonroi-cli process never has its live in-flight rows clobbered.
 *
 * Two row classes:
 *  - `tool_calls.status = 'pending'`  and `started_at` older than threshold
 *    → set status='aborted', completed_at=now (so forensics can distinguish
 *    "tool exec threw" (errored) from "process died before result" (aborted))
 *  - `messages.status = 'pending'`    and `created_at` older than threshold
 *    → set status='aborted'
 *
 * Returns the row counts changed (mostly for tests + ops visibility).
 */
export function sweepStalePendingRows(staleAfterMs = 5 * 60 * 1000): { toolCalls: number; messages: number } {
  const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
  try {
    const db = getDatabase();
    const toolCalls = db
      .prepare(`
        UPDATE tool_calls
        SET status = 'aborted', completed_at = started_at
        WHERE status = 'pending' AND started_at < ?
      `)
      .run(cutoff) as { changes: number };
    const messages = db
      .prepare(`
        UPDATE messages
        SET status = 'aborted'
        WHERE status = 'pending' AND created_at < ?
      `)
      .run(cutoff) as { changes: number };
    return { toolCalls: toolCalls.changes, messages: messages.changes };
  } catch (err) {
    console.error(`[transcript] sweepStalePendingRows failed: ${(err as Error)?.message}`);
    return { toolCalls: 0, messages: 0 };
  }
}

/**
 * Write-ahead persistence for a FINISHED tool call — the missing half of
 * {@link persistToolCallWriteAhead}.
 *
 * `tool_calls.status='completed'` and every `tool_results` row used to be written
 * only by {@link appendMessages} at turn end. A turn killed before that point
 * (the turn-idle watchdog aborting a wedged tool, session 7ec700df5589) lost the
 * durable record of work that had ALREADY SUCCEEDED: 9 `tool_calls` left
 * `pending`, 0 `tool_results`, and nothing for sub-session absorption to find
 * ("No assistant messages found to absorb"), discarding ~20.5 min of council work.
 *
 * Called as each tool result lands, so the trail survives an aborted turn. The
 * end-of-turn `appendMessages(...)` remains AUTHORITATIVE — it deletes and
 * rewrites the row with the final payload — so this never double-writes.
 *
 * Fail-open: this sits in the orchestrator hot path and must never throw.
 */
export function persistToolResultWriteAhead(
  sessionId: string,
  toolCallId: string,
  result: { success: boolean; output?: string; error?: string },
): void {
  const now = new Date().toISOString();
  try {
    const db = getDatabase();
    const row = db
      .prepare("SELECT id FROM tool_calls WHERE session_id = ? AND tool_call_id = ?")
      .get(sessionId, toolCallId) as { id: number } | undefined;
    if (!row) {
      // The call write-ahead did not run (or the session/id is wrong). Nothing to
      // hang a result off — log so a broken wiring is diagnosable, don't throw.
      logger.error("storage", "[transcript] persistToolResultWriteAhead: no tool_calls row", {
        sessionId,
        toolCallId,
      });
      return;
    }
    db.prepare("UPDATE tool_calls SET status = 'completed', completed_at = ? WHERE id = ?").run(now, row.id);
    // Idempotent: one result per call (loadStoredToolResults keys by
    // tool_call_id, so a second row would just shadow the first).
    db.prepare("DELETE FROM tool_results WHERE tool_call_row_id = ?").run(row.id);
    db.prepare(`
        INSERT INTO tool_results (tool_call_row_id, output_kind, output_json, success, created_at)
        VALUES (?, 'text', ?, ?, ?)
      `).run(row.id, JSON.stringify(result), Number(result.success), now);
  } catch (err) {
    logger.error("storage", `[transcript] persistToolResultWriteAhead failed: ${(err as Error).message}`, {
      sessionId,
      toolCallId,
    });
  }
}

export function markToolCallErrored(sessionId: string, toolCallId: string, errorMessage: string): void {
  const now = new Date().toISOString();
  try {
    getDatabase()
      .prepare(`
        UPDATE tool_calls
        SET status = 'errored', completed_at = ?, args_json = COALESCE(args_json, ?)
        WHERE session_id = ? AND tool_call_id = ?
      `)
      // `errorMessage` is a caught error's `.message` copied verbatim
      // (src/orchestrator/tool-engine.ts:3305-3310) and this row is persisted to
      // ~/.muonroi-cli/muonroi.db, so it needs the same treatment
      // `logInteraction` already gives the twin `tool_result` row it writes a
      // few lines later at tool-engine.ts:3373. An MCP tool or a fetch-style
      // tool that fails auth throws with the header or key in its message.
      //
      // Unlike `message_json` / a real `args_json`, this value is NOT functional
      // state: the COALESCE only fills the column when the write-ahead never
      // recorded the true arguments, making it a pure post-mortem breadcrumb.
      // Redacting it therefore cannot change what the model is re-served.
      .run(now, JSON.stringify({ error: redactSecrets(errorMessage).slice(0, 500) }), sessionId, toolCallId);
  } catch (err) {
    // Fail-open (this runs in the orchestrator hot path), but not silent.
    logger.error("storage", `[transcript] markToolCallErrored failed: ${(err as Error)?.message}`, {
      sessionId,
      toolCallId,
    });
  }
}
