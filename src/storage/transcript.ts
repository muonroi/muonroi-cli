import type { ModelMessage } from "ai";
import { getCompactionSummaryText } from "../orchestrator/compaction";
import { isPersistedShrinkSpec, type PersistedShrinkSpec } from "../orchestrator/compaction-budget";
import { isCompactedToolOutput, isCompactorElisionMarker } from "../orchestrator/subagent-compactor.js";
import { WORKING_CONTEXT_TAG } from "../orchestrator/working-context.js";
import { getResponseTaskType, isResponseTool } from "../pil/response-tools";
import type { ChatEntry, ToolCall, ToolResult } from "../types/index";
import { logger, redactSecrets } from "../utils/logger.js";
import { getDatabase, type SQLiteDatabase, withTransaction } from "./db";
import { extractToolResultFromOutput, getOutputKind, isOutputSuccess } from "./tool-results";
import { buildEffectiveTranscript, type LoadedTranscriptState, type PersistedCompaction } from "./transcript-view";

interface MessageRow {
  session_id: string;
  seq: number;
  role: string;
  message_json: string;
  created_at: string;
}

interface StoredToolCallRow {
  id: number;
  tool_call_id: string;
  tool_name: string;
  args_json: string;
}

interface StoredToolResultRow {
  tool_call_id: string;
  output_json: string;
}

interface CompactionRow {
  session_id: string;
  first_kept_seq: number;
  summary: string;
  tokens_before: number;
  created_at: string;
  shrink_json?: string | null;
}

interface EffectiveMessageRecord {
  message: ModelMessage;
  seq: number | null;
  timestamp: Date;
}

/**
 * On resume, scrub raw base64 image payloads from historical tool results.
 * Older sessions may have multi-MB Playwright screenshots inlined in tool
 * outputs (the vision bridge used to leave them in place when the proxy
 * failed). Loading them back into context causes provider calls to overflow
 * the model's max context. We replace each oversized base64 blob with a
 * stable placeholder so the resumed conversation stays under the limit.
 */
function sanitizeBase64InMessageJson(json: string): string {
  if (json.length < 50_000) return json;
  // Strip data URIs first (`data:image/png;base64,...`).
  let scrubbed = json.replace(
    /data:image\/[a-z+]+;base64,[A-Za-z0-9+/]{1000,}={0,2}/g,
    "[image data removed on resume]",
  );
  // Then strip any remaining oversized base64 string literals — likely raw
  // image payloads in MCP tool result fields (e.g. {"data":"iVBORw0KGgo..."}).
  scrubbed = scrubbed.replace(/"[A-Za-z0-9+/]{2000,}={0,2}"/g, '"[image data removed on resume]"');
  return scrubbed;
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

function loadMessageRows(sessionId: string): MessageRow[] {
  const rows = getDatabase()
    .prepare(`
    SELECT session_id, seq, role, message_json, created_at
    FROM messages
    WHERE session_id = ?
    ORDER BY seq ASC
  `)
    .all(sessionId) as MessageRow[];
  for (const row of rows) {
    if (row.role === "tool") row.message_json = sanitizeBase64InMessageJson(row.message_json);
  }
  return rows;
}

/**
 * Round 9 (G11c) — a single malformed `message_json` row must not take down
 * the WHOLE session load. Measured live: a sub-session's turn aborted mid-
 * stream (a `ToolCallMarkupLeakError` propagating uncaught out of an
 * unguarded compaction summary call — see compaction.ts/orchestrator.ts),
 * and the NEXT top-level turn on the resumed parent session failed instantly
 * with a raw, uncustomized `JSON Parse error: Expected ']'` — every row this
 * session ever persisted parsed cleanly on inspection, so the malformed JSON
 * was constructed transiently during that turn's own processing, not
 * corrupted at rest; the exact call site could not be pinned down from the
 * available forensics (no error interaction_log row, no corrupted persisted
 * data). Regardless of which future turn produces a bad row, resuming a
 * session must survive it: each row is parsed independently here — a row
 * that fails to parse is logged (session id + seq, for forensics) and
 * OMITTED from the returned transcript rather than throwing and aborting the
 * whole resume.
 */
function parseMessageRowsSafely(rows: readonly MessageRow[]): {
  messages: ModelMessage[];
  seqs: number[];
  timestamps: Date[];
} {
  const messages: ModelMessage[] = [];
  const seqs: number[] = [];
  const timestamps: Date[] = [];
  for (const row of rows) {
    let message: ModelMessage;
    try {
      message = JSON.parse(row.message_json) as ModelMessage;
    } catch (err) {
      logger.error("storage", "Skipping unparseable message row on resume — the rest of the session still loads", {
        sessionId: row.session_id,
        seq: row.seq,
        role: row.role,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    messages.push(message);
    seqs.push(row.seq);
    timestamps.push(new Date(row.created_at));
  }
  return { messages, seqs, timestamps };
}

interface RawToolCallPart {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
}

interface RawToolResultPart {
  type: "tool-result";
  toolCallId: string;
  toolName?: string;
}

function isRawToolCallPart(part: unknown): part is RawToolCallPart {
  return (
    !!part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "tool-call" &&
    typeof (part as { toolCallId?: unknown }).toolCallId === "string"
  );
}

function isRawToolResultPart(part: unknown): part is RawToolResultPart {
  return (
    !!part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "tool-result" &&
    typeof (part as { toolCallId?: unknown }).toolCallId === "string"
  );
}

/**
 * Round 10 (G8 HIGH B) — a resumed transcript can carry an ORPHANED
 * tool-call/tool-result pairing even after `parseMessageRowsSafely` (round
 * 9) correctly skips a single malformed row: measured repro — a malformed
 * assistant message carrying a `tool-call` part gets skipped, but the `tool`
 * role message carrying ITS result survives (a separate row, itself
 * well-formed), leaving `[..., tool, ...]` with a `toolCallId` the provider
 * has never seen an assistant declare. Every OpenAI-compatible provider
 * rejects that shape outright (measured: a 400 on the very next call) —
 * round 9 made resume survive a bad row, but did not make the SURVIVING
 * messages internally consistent.
 *
 * Sanitizes both directions, scoped to ONE already-assembled transcript (the
 * caller always applies this per-session, never across a session boundary,
 * so a parent's tool call is never "matched" by an unrelated child's result
 * or vice versa):
 *   - a tool-result whose `toolCallId` matches no assistant tool-call
 *     ANYWHERE in this transcript is dropped (just that part; the whole
 *     `tool` message too, if every part in it turns out orphaned);
 *   - an assistant tool-call with no matching tool-result anywhere in this
 *     transcript gets a SYNTHETIC one inserted right after its message,
 *     rather than the tool-call being stripped from the assistant message.
 *     Stripping risks leaving that message with no content at all (most
 *     providers reject an empty assistant message too, trading one 400 for
 *     another) and erases the model's own record that it tried to act.
 *     Inserting a result uses the IDENTICAL `{type:"tool-result",
 *     output:{type:"text", value}}` shape this codebase already sends to
 *     production providers today for an ELIDED (not missing) result — see
 *     `subagent-compactor.ts`'s stub construction — so this is a shape every
 *     provider this codebase talks to already accepts.
 */
function sanitizeToolCallPairing<
  T extends { messages: ModelMessage[]; seqs: ReadonlyArray<number | null>; timestamps: readonly Date[] },
>(state: T): T {
  const { messages, seqs, timestamps } = state;

  const resultIdsPresent = new Set<string>();
  for (const m of messages) {
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const part of m.content as unknown[]) {
      if (isRawToolResultPart(part)) resultIdsPresent.add(part.toolCallId);
    }
  }

  const callIdsPresent = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content as unknown[]) {
      if (isRawToolCallPart(part)) callIdsPresent.add(part.toolCallId);
    }
  }

  const outMessages: ModelMessage[] = [];
  const outSeqs: Array<number | null> = [];
  const outTimestamps: Date[] = [];
  let droppedResults = 0;
  let synthesizedResults = 0;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const seq = seqs[i] ?? null;
    const ts = timestamps[i]!;

    if (m.role === "tool" && Array.isArray(m.content)) {
      const originalParts = m.content as unknown[];
      const kept = originalParts.filter((part) => {
        if (!isRawToolResultPart(part)) return true; // pass through anything else untouched
        const ok = callIdsPresent.has(part.toolCallId);
        if (!ok) droppedResults++;
        return ok;
      });
      if (kept.length === 0) continue; // whole message became empty — drop it (skip pushing seq/timestamp too)
      outMessages.push(kept.length === originalParts.length ? m : ({ ...m, content: kept } as ModelMessage));
      outSeqs.push(seq);
      outTimestamps.push(ts);
      continue;
    }

    outMessages.push(m);
    outSeqs.push(seq);
    outTimestamps.push(ts);

    if (m.role === "assistant" && Array.isArray(m.content)) {
      const missing = (m.content as unknown[]).filter(
        (part) => isRawToolCallPart(part) && !resultIdsPresent.has(part.toolCallId),
      ) as RawToolCallPart[];
      if (missing.length > 0) {
        synthesizedResults += missing.length;
        outMessages.push({
          role: "tool",
          content: missing.map((part) => ({
            type: "tool-result",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: {
              type: "text",
              value: "[tool result unavailable — could not be resumed for this session]",
            },
          })),
        } as unknown as ModelMessage);
        outSeqs.push(null);
        outTimestamps.push(ts);
      }
    }
  }

  if (droppedResults > 0 || synthesizedResults > 0) {
    logger.warn("storage", "Sanitized orphaned tool-call/tool-result pairing on resume", {
      droppedResults,
      synthesizedResults,
    });
  }

  return { ...state, messages: outMessages, seqs: outSeqs, timestamps: outTimestamps };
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

export function loadRawTranscript(sessionId: string): ModelMessage[] {
  const { messages, seqs, timestamps } = parseMessageRowsSafely(loadMessageRows(sessionId));
  return sanitizeToolCallPairing({ messages, seqs, timestamps }).messages;
}

export function loadTranscriptState(sessionId: string): LoadedTranscriptState {
  const rows = loadMessageRows(sessionId);
  const { messages, seqs, timestamps } = parseMessageRowsSafely(rows);
  return sanitizeToolCallPairing(buildEffectiveTranscript(messages, seqs, timestamps, loadLatestCompaction(sessionId)));
}

export function loadTranscript(sessionId: string): ModelMessage[] {
  return loadTranscriptState(sessionId).messages;
}

interface ChainMessageRecord {
  sessionId: string;
  message: ModelMessage;
  seq: number | null;
  timestamp: Date;
}

/**
 * Resume a session together with every session in its conversation tree.
 *
 * When a session has spawned child sessions (silent rotations, sub-agents,
 * sub-sessions), resuming only the parent loses the work that happened in the
 * children. This loader walks up to the root and then down through all
 * descendants, applies each session's own compaction, merges the messages
 * chronologically, and returns them as one flat transcript for the model.
 *
 * Sequence numbers from sessions other than the one being resumed are replaced
 * with `null` so that usage attribution and compaction still belong to the
 * resumed session.
 */
export function loadSessionChainTranscriptState(sessionId: string): LoadedTranscriptState {
  const chain = getSessionChain(sessionId);
  if (chain.length <= 1) {
    return loadTranscriptState(sessionId);
  }

  const records: ChainMessageRecord[] = [];
  for (const sid of chain) {
    const rows = loadMessageRows(sid);
    const { messages, seqs, timestamps } = parseMessageRowsSafely(rows);
    // Sanitized PER SESSION, before merging into the flat cross-session
    // `records` list — a tool call in one session must never be "matched"
    // by an unrelated result from another session in the same chain.
    const effective = sanitizeToolCallPairing(
      buildEffectiveTranscript(messages, seqs, timestamps, loadLatestCompaction(sid)),
    );

    for (let i = 0; i < effective.messages.length; i++) {
      records.push({
        sessionId: sid,
        message: effective.messages[i],
        seq: effective.seqs[i],
        timestamp: effective.timestamps[i],
      });
    }
  }

  // getSessionChain already orders sessions by creation time. Preserve each
  // session's internal effective-transcript order (especially compaction
  // summaries, which must precede their kept tail) instead of re-sorting by
  // individual message timestamps.
  return {
    messages: records.map((r) => r.message),
    seqs: records.map((r) => (r.sessionId === sessionId ? r.seq : null)),
    timestamps: records.map((r) => r.timestamp),
    compaction: loadLatestCompaction(sessionId),
  };
}

/**
 * One node of the session tree that a single resumed TUI hosts: the root
 * conversation plus every rotation / sub-agent descendant. Powers the rail's
 * "Sessions" block so the multi-session structure is visible after resume
 * (the message content is already merged by loadSessionChainTranscriptState;
 * this exposes WHICH sessions produced it).
 */
export interface SessionChainNode {
  id: string;
  kind: "conversation" | "rotation" | "subagent" | null;
  model: string | null;
  status: string | null;
  messageCount: number;
  parentId: string | null;
  /** Tree depth: 0 = root, 1 = direct child, … (for indented rendering). */
  depth: number;
  /** True for the node whose id was passed to resume (the "current" session). */
  isCurrent: boolean;
}

/**
 * Enumerate the full session chain (root + all descendants) with per-session
 * metadata, ordered root-first then by creation time. Read-only; safe to call
 * on every render. Returns a single-node array for a session with no children.
 */
export function getSessionChainInfos(sessionId: string): SessionChainNode[] {
  const chain = getSessionChain(sessionId);
  if (chain.length === 0) return [];
  const db = getDatabase();
  const placeholders = chain.map(() => "?").join(",");
  let rows: Array<{
    id: string;
    parent_session_id: string | null;
    kind: string | null;
    model: string | null;
    status: string | null;
    created_at: string;
    msgs: number;
  }> = [];
  try {
    rows = db
      .prepare(`
        SELECT s.id, s.parent_session_id, s.kind, s.model, s.status, s.created_at,
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS msgs
        FROM sessions s
        WHERE s.id IN (${placeholders})
      `)
      .all(...chain) as typeof rows;
  } catch (err) {
    logger.error("storage", "getSessionChainInfos query failed", {
      sessionId,
      message: (err as Error)?.message,
    });
    return [];
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const depthOf = (id: string): number => {
    let depth = 0;
    let cur: string | undefined = id;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const parent: string | null = byId.get(cur)?.parent_session_id ?? null;
      // Only count parents that are inside this chain (the walk-up root has none).
      if (parent && byId.has(parent)) {
        depth++;
        cur = parent;
      } else {
        break;
      }
    }
    return depth;
  };

  const nodes: SessionChainNode[] = chain
    .map((id) => byId.get(id))
    .filter((r): r is NonNullable<typeof r> => r !== undefined)
    .map((r) => ({
      id: r.id,
      kind: (r.kind as SessionChainNode["kind"]) ?? null,
      model: r.model,
      status: r.status,
      messageCount: r.msgs,
      parentId: r.parent_session_id,
      depth: depthOf(r.id),
      isCurrent: r.id === sessionId,
    }));

  // Render order: shallowest first (root → children → grandchildren) so the rail
  // always shows the parent on top with descendants indented under it. Ties keep
  // getSessionChain's created_at order. A stable index-carrying sort — chain
  // created_at can tie at second granularity, so depth is the deterministic key.
  const chainIndex = new Map(nodes.map((n, i) => [n.id, i]));
  return nodes.sort((a, b) => a.depth - b.depth || chainIndex.get(a.id)! - chainIndex.get(b.id)!);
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

export function getSessionChain(sessionId: string): string[] {
  logger.debug("storage", "Resolving session chain", { sessionId });
  const db = getDatabase();

  // 1. Walk up to the root parent
  let rootId = sessionId;
  const visitedUp = new Set<string>();
  while (rootId && !visitedUp.has(rootId)) {
    visitedUp.add(rootId);
    try {
      const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(rootId) as
        | { parent_session_id: string | null }
        | undefined;
      if (row?.parent_session_id) {
        rootId = row.parent_session_id;
      } else {
        break;
      }
    } catch (err) {
      // The chain falls back to the subtree under the last resolved ancestor,
      // which undercounts the resumed session's cost total — make that visible.
      logger.warn("storage", "getSessionChain: parent lookup failed — chain truncated", {
        sessionId,
        at: rootId,
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }

  // 2. Find all descendants of the root session using a BFS queue to handle multiple child branches
  const allIds = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    try {
      const children = db.prepare("SELECT id FROM sessions WHERE parent_session_id = ?").all(currentId) as Array<{
        id: string;
      }>;
      for (const child of children) {
        if (!allIds.has(child.id)) {
          allIds.add(child.id);
          queue.push(child.id);
        }
      }
    } catch (err) {
      logger.error("storage", `Failed to query child sessions for ${currentId} during walk`, { error: err });
    }
  }

  // 3. Sort chronologically by querying the database for all matched sessions ordered by created_at.
  // created_at is a millisecond ISO string, so a parent and the child forked
  // from it in the same millisecond TIE — and SQLite then returns them in its
  // scan order (the random-hex primary key), putting the child FIRST about half
  // the time. Every consumer treats chain[0] as the root (buildChatEntries skips
  // index 0 when reconciling absorbed answers / helper receipts; the resume
  // transcript concatenates in chain order), so the tie must break by insertion
  // order: rowid is monotonic on this rowid table, and a child row is always
  // INSERTed after its parent already exists (createSession, then linkChild).
  let chain: string[] = [];
  try {
    const placeholders = Array.from(allIds)
      .map(() => "?")
      .join(",");
    const sortedRows = db
      .prepare(`
      SELECT id FROM sessions
      WHERE id IN (${placeholders})
      ORDER BY created_at ASC, rowid ASC
    `)
      .all(...Array.from(allIds)) as Array<{ id: string }>;
    chain = sortedRows.map((r) => r.id);
  } catch (err) {
    logger.error("storage", `Failed to sort session chain for root ${rootId}`, { error: err });
    // Fallback to unsorted array if query fails
    chain = Array.from(allIds);
  }
  logger.debug("storage", "Resolved session chain successfully", { sessionId, chainLength: chain.length, chain });
  return chain;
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

/**
 * Did THIS session (or any session in its chain) actually drive a FLOW workflow?
 *
 * The FLOW task list is derived from `.planning/PLAN.md`, which belongs to the
 * WORKING DIRECTORY, not to a session — every session opened in a repo that
 * once had a plan would otherwise inherit it. That is exactly how resuming a
 * chat that never wrote a todo came back with a pinned checklist of someone
 * else's finished plan. Restoring it is only correct when this conversation is
 * the one running that workflow.
 */
export function sessionUsedFlowWorkflow(sessionId: string): boolean {
  const chain = getSessionChain(sessionId);
  const db = getDatabase();
  for (const id of chain) {
    try {
      const row = db
        .prepare(`
          SELECT 1 AS hit
          FROM tool_calls
          WHERE session_id = ? AND (tool_name LIKE 'flow\\_%' ESCAPE '\\' OR tool_name LIKE 'gsd\\_%' ESCAPE '\\')
          LIMIT 1
        `)
        .get(id) as { hit: number } | undefined;
      if (row) return true;
    } catch (err) {
      logger.error("storage", "[transcript] sessionUsedFlowWorkflow query failed", {
        sessionId: id,
        message: (err as Error)?.message,
      });
    }
  }
  return false;
}

export function getLastTodoWriteArgs(sessionId: string): string | null {
  const chain = getSessionChain(sessionId);
  const db = getDatabase();
  for (let i = chain.length - 1; i >= 0; i--) {
    try {
      const row = db
        .prepare(`
          SELECT args_json
          FROM tool_calls
          WHERE session_id = ? AND tool_name = 'todo_write'
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(chain[i]) as { args_json: string } | undefined;
      if (row?.args_json) {
        return row.args_json;
      }
    } catch {
      // ignore and check parent
    }
  }
  return null;
}

/**
 * Persist the approved plan text for a session so that "tiếp tục"/"continue"
 * turns (which are classified as chitchat/general by PIL Pass 0) can re-inject
 * the APPROVED PLAN section into the system prompt instead of forgetting context.
 *
 * Stored as a synthetic tool_call row (tool_name='__approved_plan') so we reuse
 * the existing schema and getLast* query pattern without a new table/migration.
 * The planText is stored verbatim in args_json.
 */
export function persistApprovedPlan(sessionId: string, planText: string): void {
  if (!sessionId || !planText) return;
  const db = getDatabase();
  const toolCallId = `approved-plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  try {
    db.prepare(`
      INSERT OR REPLACE INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at, completed_at)
      VALUES (?, 0, ?, '__approved_plan', ?, 'completed', ?, ?)
    `).run(sessionId, toolCallId, planText, now, now);
  } catch {
    /* best-effort persistence; never block the turn */
  }
}

/** The `/ideal start` a session's orchestrator is coordinating (see orchestrator/ideal-coordination.ts). */
export interface PersistedIdealRun {
  goal: string;
  /** ISO timestamp; every delegation started at or after it belongs to the run. */
  startedAt: string;
  /** HEAD of the repository when the run started; the base of "commits since" (orchestrator/deliverable-gate.ts). */
  baseCommit?: string;
  /** Host autopilot state (orchestrator/ideal-autopilot.ts); absent on records written before it existed. */
  autopilot?: PersistedAutopilot;
}

/** Why the host stopped starting turns by itself; orchestrator/ideal-autopilot.ts describes each. */
export const AUTOPILOT_STOP_REASONS = [
  "complete",
  "budget_turns",
  "budget_cost",
  "budget_wall",
  "no_progress",
  "user_message",
  "user_interrupt",
  "user_abort",
  "needs_human",
  "autowake_off",
  "error",
] as const;
export type AutopilotStopReason = (typeof AUTOPILOT_STOP_REASONS)[number];

/** What the host last observed; progress is any difference between two of these. */
export interface AutopilotSignals {
  /** Fingerprint of the working tree (HEAD + every changed file's path/mtime/size). */
  workspace: string;
  /** Delegations of the run that were started / that reached a terminal status. */
  delegationsStarted: number;
  delegationsFinished: number;
  /** FLOW phase | plan verified | implementation verification. */
  flow: string;
}

export interface PersistedAutopilot {
  status: "running" | "stopped";
  /** ISO; start of the budget window. Reset by `/ideal start` and `/ideal resume`. */
  armedAt: string;
  /** Turns the host started itself in this budget window. */
  turns: number;
  /** Same, across every window of this run (resume keeps counting). */
  totalTurns: number;
  /** Consecutive turn ends with no host-observable progress. */
  noProgressStreak: number;
  /** Consecutive turns ended by a transient (watchdog) error; absent in records written before it existed = 0. */
  transientErrorStreak?: number;
  signals: AutopilotSignals;
  /** USD spent in this window as of the last evaluation; null when unmeasurable. */
  spentUsd: number | null;
  stop?: { reason: AutopilotStopReason; detail: string; at: string };
}

function parseAutopilot(value: unknown): PersistedAutopilot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const a = value as Partial<PersistedAutopilot>;
  const sig = a.signals as Partial<AutopilotSignals> | undefined;
  const stop = a.stop as Partial<NonNullable<PersistedAutopilot["stop"]>> | undefined;
  const validStop =
    stop === undefined ||
    (typeof stop.detail === "string" &&
      typeof stop.at === "string" &&
      (AUTOPILOT_STOP_REASONS as readonly string[]).includes(stop.reason as string));
  if (
    (a.status !== "running" && a.status !== "stopped") ||
    typeof a.armedAt !== "string" ||
    !Number.isSafeInteger(a.turns) ||
    !Number.isSafeInteger(a.totalTurns) ||
    !Number.isSafeInteger(a.noProgressStreak) ||
    !(a.transientErrorStreak === undefined || Number.isSafeInteger(a.transientErrorStreak)) ||
    !sig ||
    typeof sig.workspace !== "string" ||
    !Number.isSafeInteger(sig.delegationsStarted) ||
    !Number.isSafeInteger(sig.delegationsFinished) ||
    typeof sig.flow !== "string" ||
    !(a.spentUsd === null || typeof a.spentUsd === "number") ||
    !validStop
  )
    return undefined;
  return a as PersistedAutopilot;
}

const IDEAL_RUN_TOOL = "__ideal_run";

/**
 * Persist (or, with `null`, close) the session's `/ideal` run record, so
 * `/ideal status` and `/ideal abort` still find the run after a CLI restart or
 * `--session` resume. Keyed on the SESSION, never on the working directory:
 * `.planning/` state belongs to the cwd and would leak into sessions that never
 * started the run (project_cwd_owned_state_leaks_into_sessions).
 *
 * Stored as a synthetic tool_call row like `__approved_plan` above — no new
 * table or migration; the newest row wins, and a `closed` row ends the run.
 * Returns false (after logging) when the row could not be written.
 */
export function persistIdealRun(sessionId: string, run: PersistedIdealRun | null): boolean {
  if (!sessionId) return false;
  const now = new Date().toISOString();
  const toolCallId = `ideal-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    getDatabase()
      .prepare(`
      INSERT INTO tool_calls (session_id, message_seq, tool_call_id, tool_name, args_json, status, started_at, completed_at)
      VALUES (?, 0, ?, ?, ?, 'completed', ?, ?)
    `)
      .run(sessionId, toolCallId, IDEAL_RUN_TOOL, JSON.stringify(run ?? { closed: true }), now, now);
    return true;
  } catch (err) {
    logger.error("storage", "Failed to persist /ideal run record", {
      sessionId,
      closing: run === null,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** The session family's open `/ideal` run, or null when none was started or the last one was closed. */
export function getLastIdealRun(sessionId: string): PersistedIdealRun | null {
  const chain = getSessionChain(sessionId);
  if (chain.length === 0) return null;
  let argsJson: string | undefined;
  try {
    argsJson = (
      getDatabase()
        .prepare(`
      SELECT args_json FROM tool_calls
      WHERE tool_name = ? AND session_id IN (${chain.map(() => "?").join(",")})
      ORDER BY id DESC
      LIMIT 1
    `)
        .get(IDEAL_RUN_TOOL, ...chain) as { args_json: string } | undefined
    )?.args_json;
  } catch (err) {
    logger.error("storage", "Failed to read /ideal run record", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  if (!argsJson) return null;
  try {
    const parsed = JSON.parse(argsJson) as Partial<PersistedIdealRun> & { closed?: boolean };
    if (parsed.closed || typeof parsed.goal !== "string" || typeof parsed.startedAt !== "string") return null;
    const autopilot = parseAutopilot(parsed.autopilot);
    if (parsed.autopilot !== undefined && !autopilot)
      logger.warn("storage", "Unreadable /ideal autopilot state — treating the autopilot as not armed", { sessionId });
    return {
      goal: parsed.goal,
      startedAt: parsed.startedAt,
      ...(typeof parsed.baseCommit === "string" && parsed.baseCommit ? { baseCommit: parsed.baseCommit } : {}),
      ...(autopilot ? { autopilot } : {}),
    };
  } catch (err) {
    logger.error("storage", "Unparseable /ideal run record — treating the run as absent", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Load the most recent persisted approved plan for this session (or parent chain). */
export function getLastApprovedPlan(sessionId: string): string | null {
  const chain = getSessionChain(sessionId);
  const db = getDatabase();
  for (let i = chain.length - 1; i >= 0; i--) {
    try {
      // 1) Prefer our synthetic persisted row (written by setPlanContext + persistApprovedPlan).
      const synthetic = db
        .prepare(`
          SELECT args_json
          FROM tool_calls
          WHERE session_id = ? AND tool_name = '__approved_plan'
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(chain[i]) as { args_json: string } | undefined;
      if (synthetic?.args_json) {
        return synthetic.args_json;
      }

      // 2) Fallback: scan real plan tool_calls (respond_plan / generate_plan) written by
      //    council, PIL response-tools, or generate_plan UI. Extract a human-readable slice.
      const planRow = db
        .prepare(`
          SELECT args_json, tool_name
          FROM tool_calls
          WHERE session_id = ? AND tool_name IN ('respond_plan', 'generate_plan')
          ORDER BY id DESC
          LIMIT 1
        `)
        .get(chain[i]) as { args_json: string; tool_name: string } | undefined;
      if (planRow?.args_json) {
        try {
          const parsed = JSON.parse(planRow.args_json);
          // respond_plan shape typically has { steps, assumptions?, risks? } or { plan: {...} }
          const candidate = parsed?.plan ?? parsed;
          if (candidate && (Array.isArray(candidate.steps) || typeof candidate === "object")) {
            return JSON.stringify(candidate, null, 2);
          }
          // generate_plan may carry raw text or { content, steps }
          if (typeof parsed === "string") return parsed;
          if (parsed && typeof parsed === "object") return JSON.stringify(parsed, null, 2);
        } catch {
          // not JSON — return as-is (may be a raw string payload)
          if (typeof planRow.args_json === "string" && planRow.args_json.trim().length > 0) {
            return planRow.args_json;
          }
        }
      }
    } catch {
      // ignore and check parent
    }
  }
  return null;
}

function indexMessageInFts(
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
