/**
 * Read a session's persisted message rows and make them safe to resume: oversized base64 is
 * scrubbed, each row is parsed on its own (a malformed row is skipped, not fatal), and orphaned
 * tool-call / tool-result pairs are repaired.
 */
import type { ModelMessage } from "ai";
import { logger } from "../utils/logger.js";
import { getDatabase } from "./db";

interface MessageRow {
  session_id: string;
  seq: number;
  role: string;
  message_json: string;
  created_at: string;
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

export function loadMessageRows(sessionId: string): MessageRow[] {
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
export function parseMessageRowsSafely(rows: readonly MessageRow[]): {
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
export function sanitizeToolCallPairing<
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
