/**
 * One job: the search_session_history tool — bounded FTS5 / literal search
 * over every session's message history.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { logger } from "../utils/logger.js";
import { MAX_TOOL_OUTPUT_CHARS } from "./builtin-output.js";

export function buildSearchSessionHistoryTool(): Tool {
  return dynamicTool({
    description:
      'Search the full message history across all sessions. Default query_mode=fts accepts SQLite FTS5 MATCH grammar: term* is a prefix search; bare * is invalid and never means browse all. Use query_mode=literal for a quoted phrase containing punctuation such as auto-edit; literal punctuation is not a match-all. In FTS expressions quote punctuated terms, e.g. "auto-edit" OR approval. ' +
      "Returns bounded excerpts with session/sequence references, not full transcripts. " +
      "Narrow the query for omitted field content; use next_offset to page through remaining matches.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "FTS5 MATCH expression query (e.g. 'compaction AND error' or 'content:Vitest').",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Match offset, starting at 0. Use next_offset for the next page.",
        },
        query_mode: {
          type: "string",
          enum: ["fts", "literal"],
          description:
            "fts (default) preserves MATCH operators; literal treats the entire query as a quoted phrase, not an operator expression.",
        },
      },
      required: ["query"],
    }),
    execute: async (input: any) => {
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query) {
        return "ERROR: query MATCH expression is required.";
      }
      const offset = input.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) return "ERROR: offset must be a non-negative integer.";
      const queryMode = input.query_mode ?? "fts";
      if (queryMode !== "fts" && queryMode !== "literal") return "ERROR: query_mode must be fts or literal.";
      if (queryMode === "fts" && /^\*+$/.test(query))
        return "ERROR unsupported_fts_wildcard: bare * is not a valid SQLite FTS5 query and does not mean browse all sessions. Supply a word or term* prefix; use query_mode=literal for text containing punctuation. No search was executed.";
      const matchQuery = queryMode === "literal" ? `"${query.replace(/"/g, '""')}"` : query;
      try {
        const { getDatabase } = await import("../storage/db.js");
        const db = getDatabase();
        // Wrap FTS search query execution in try-catch to prevent malformed FTS syntax crashes (fixing GAP-03)
        const rows = db
          .prepare(`
            SELECT session_id, seq, role, tool_name, content, tool_args, tool_output
            FROM session_history_fts
            WHERE session_history_fts MATCH ?
            ORDER BY rank
            LIMIT 50 OFFSET ?
          `)
          .all(matchQuery, offset) as Array<{
          session_id: string;
          seq: number;
          role: string;
          tool_name: string | null;
          content: string | null;
          tool_args: string | null;
          tool_output: string | null;
        }>;

        if (rows.length === 0) {
          return `No session history matched the query: "${query.slice(0, 512)}${query.length > 512 ? "… [query truncated]" : ""}"`;
        }

        const results = rows.map((row) => {
          const truncatedFields: Record<string, number> = {};
          const excerpt = (field: string, value: string | null) => {
            if (value == null) return undefined;
            const fieldLimit = Math.min(512, Math.floor(MAX_TOOL_OUTPUT_CHARS / 64));
            if (value.length <= fieldLimit) return value;
            truncatedFields[field] = value.length;
            const head = Math.floor(fieldLimit * 0.75);
            return `${value.slice(0, head)}\n[excerpt; ${value.length} total characters]\n${value.slice(-(fieldLimit - head))}`;
          };
          return {
            session_id: row.session_id,
            seq: row.seq,
            role: row.role,
            tool_name: excerpt("tool_name", row.tool_name),
            content: excerpt("content", row.content),
            tool_args: excerpt("tool_args", row.tool_args),
            tool_output: excerpt("tool_output", row.tool_output),
            truncated_fields: truncatedFields,
          };
        });
        const serialize = () =>
          JSON.stringify(
            {
              query: query.slice(0, 512),
              query_truncated: query.length > 512,
              query_mode: queryMode,
              match_count: rows.length,
              returned_count: results.length,
              truncated:
                results.length < rows.length || results.some((r) => Object.keys(r.truncated_fields).length > 0),
              next_offset: results.length < rows.length || rows.length === 50 ? offset + results.length : null,
              results,
            },
            null,
            2,
          );
        let output = serialize();
        while (output.length > MAX_TOOL_OUTPUT_CHARS && results.length > 0) {
          results.pop();
          output = serialize();
        }
        return output;
      } catch (err) {
        logger.file("warn", "storage", "Session history search failed", { error: err });
        return `ERROR: FTS MATCH query failed: ${(err as Error).message}. Quote punctuated terms (e.g. "auto-edit") in FTS expressions, or use query_mode="literal" for a literal phrase.`;
      }
    },
  });
}
