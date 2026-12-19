/**
 * One job: the retrieve_tool_result tool — exact recovery of a previous tool
 * call's result or arguments from the local cache, disk and session history.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { nonToolCallIdKind, wrongIdKindPointer } from "../orchestrator/internal-ids.js";
import { carriesElidedArgsMarker } from "../orchestrator/subagent-compactor.js";
import { listToolEvidence } from "../storage/tool-evidence-index.js";
import { logger } from "../utils/logger.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { MAX_TOOL_OUTPUT_CHARS } from "./builtin-output.js";

export function buildRetrieveToolResultTool(ctx: BuiltinToolContext): Tool {
  const { opts } = ctx;
  return dynamicTool({
    description:
      "Retrieve the full output of a previous tool call by tool_call_id (local cache, disk, session history). " +
      "view=index (no ID) lists local refs matching `query` (tool name, ID or input path). view=arguments reads the original arguments. Page with max_chars/chunk_index.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        tool_call_id: {
          type: "string",
          description: "Complete tool call ID; not needed for view=index.",
        },
        view: {
          type: "string",
          enum: ["result", "arguments", "index"],
          description: "Default result.",
        },
        query: {
          type: "string",
          maxLength: 256,
          description: "Filter for view=index.",
        },
        max_chars: {
          type: "number",
          description: "Chunk size limit.",
        },
        chunk_index: {
          type: "number",
          description: "0-based chunk (default 0).",
        },
      },
      // execute checks the ID requirement after handling view=index.
    }),
    execute: async (input: any) => {
      if (input.view === "index") {
        if (input.chunk_index !== undefined && (!Number.isSafeInteger(input.chunk_index) || input.chunk_index < 0))
          return "ERROR: chunk_index must be a non-negative integer.";
        try {
          return JSON.stringify(
            await listToolEvidence(opts?.sessionId, { query: input.query, chunkIndex: input.chunk_index }),
          );
        } catch (err) {
          logger.file("warn", "storage", "Local evidence index unavailable", {
            error: err instanceof Error ? err.message : String(err),
          });
          return `ERROR: Local evidence index unavailable: ${err instanceof Error ? err.message : String(err)}. This does not establish that evidence was deleted.`;
        }
      }
      const toolCallId = typeof input.tool_call_id === "string" ? input.tool_call_id.trim() : "";
      if (!toolCallId) {
        return "ERROR: tool_call_id is required.";
      }
      // A jobId or resultVersion/digest is never a tool_call_id: route it to the
      // tool that owns it instead of a guaranteed miss across three tiers.
      const wrongKind = nonToolCallIdKind(toolCallId);
      if (wrongKind) return wrongIdKindPointer(toolCallId, wrongKind);
      const view = input.view ?? "result";
      if (view !== "result" && view !== "arguments") return "ERROR: view must be result or arguments.";
      const requestedMax = typeof input.max_chars === "number" ? input.max_chars : undefined;
      if (
        view === "arguments" &&
        requestedMax !== undefined &&
        (!Number.isSafeInteger(requestedMax) || requestedMax <= 0)
      )
        return "ERROR: max_chars must be a positive integer.";
      const maxChars = view === "arguments" ? Math.min(requestedMax ?? 4000, MAX_TOOL_OUTPUT_CHARS) : requestedMax;
      const chunkIndex = typeof input.chunk_index === "number" ? input.chunk_index : 0;
      if (view === "arguments" && (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0))
        return "ERROR: chunk_index must be a non-negative integer.";

      let content: string | null = null;
      let source = "";

      // Tier 1: LRU cache
      if (view === "result") {
        try {
          const { getArtifact } = await import("../ee/artifact-cache.js");
          const tier1 = getArtifact(toolCallId);
          if (tier1) {
            content = tier1.content;
            source = "Tier 1 LRU cache";
          }
        } catch (err) {
          console.error(`[tools:retrieve_tool_result] Tier 1 LRU check failed: ${(err as Error).message}`);
        }
      }

      // Tier 2: Disk cache
      if (view === "result" && !content) {
        try {
          const { findArtifactOnDisk } = await import("../ee/artifact-cache.js");
          const tier2 = await findArtifactOnDisk(`id=${toolCallId}`);
          if (tier2) {
            content = tier2.content;
            source = "Tier 2 disk cache";
          }
        } catch (err) {
          console.error(`[tools:retrieve_tool_result] Tier 2 disk check failed: ${(err as Error).message}`);
        }
      }

      // Tier 3: SQLite database
      if (!content && opts?.sessionId) {
        try {
          const { getSessionChain } = await import("../storage/index.js");
          const { getDatabase } = await import("../storage/db.js");
          const chain = getSessionChain(opts.sessionId);
          const db = getDatabase();
          for (let i = chain.length - 1; i >= 0; i--) {
            const row = db
              .prepare(
                view === "arguments"
                  ? `
                SELECT args_json AS output_json FROM tool_calls
                WHERE tool_call_id = ? AND session_id = ? LIMIT 1
              `
                  : `
                SELECT tr.output_json
                FROM tool_results tr
                JOIN tool_calls tc ON tc.id = tr.tool_call_row_id
                WHERE tc.tool_call_id = ? AND tc.session_id = ?
                LIMIT 1
              `,
              )
              .get(toolCallId, chain[i]) as { output_json: string } | undefined;

            if (row?.output_json) {
              const parsed = JSON.parse(row.output_json);
              if (parsed && typeof parsed === "object") {
                if (view === "arguments") {
                  if (carriesElidedArgsMarker(parsed))
                    return "ERROR: original arguments were not retained; the stored evidence contains only an elision marker. Do not replay it.";
                  content = JSON.stringify(parsed);
                } else if ("output" in parsed && typeof parsed.output === "string") {
                  content = parsed.output;
                } else if ("error" in parsed && typeof parsed.error === "string") {
                  content = `ERROR: ${parsed.error}`;
                } else {
                  content = JSON.stringify(parsed);
                }
              } else {
                content = String(parsed);
              }
              source = `Tier 3 SQLite database (session ${chain[i]})`;
              break;
            }
          }
        } catch (err) {
          logger.file("warn", "storage", "Tool evidence lookup failed", { toolCallId, view, error: err });
        }
      }

      if (content === null) {
        if (opts?.sessionId) {
          try {
            const candidates = await listToolEvidence(opts.sessionId, { prefix: toolCallId });
            const matches = candidates.entries.filter(
              (e) =>
                e.tool_call_id !== toolCallId && (view === "arguments" ? e.arguments_available : e.result_available),
            );
            if (matches.length)
              return `ERROR: Exact tool result/arguments not found for tool_call_id: ${toolCallId}. Matching local references still exist; do not infer cache loss. Copy a complete ID and retry the exact read; no candidate content was retrieved.\n${JSON.stringify({ ...candidates, entries: matches.map((e) => ({ ...e, retrieve: { ...e.retrieve, ...(view === "arguments" ? { view } : {}) } })) })}`;
          } catch (err) {
            logger.file("warn", "storage", "Missing tool evidence reference discovery failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (view === "arguments")
          return `ERROR: Original arguments not found for tool_call_id: ${toolCallId} in the current session family. No cache or remote fallback was used.`;
        return `ERROR: Tool result not found for tool_call_id: ${toolCallId} in local evidence. Discover complete local IDs with retrieve_tool_result({view:"index",query:"relevant path or tool name"}) before inferring lost evidence. For worker artifacts use delegation_read({id: jobId, toolCallId, resultVersion}) with the exact host manifest IDs. A resultVersion/digest is not a toolCallId. No semantic EE fallback was used.`;
      }

      const totalLength = content.length;
      if (maxChars !== undefined && maxChars > 0) {
        const totalChunks = Math.ceil(totalLength / maxChars);
        const start = chunkIndex * maxChars;
        const end = Math.min(start + maxChars, totalLength);
        if (start >= totalLength) {
          return `ERROR: chunk_index ${chunkIndex} is out of bounds. Total chunks available: ${totalChunks} (max_chars: ${maxChars}, total length: ${totalLength}).`;
        }
        const chunk = content.slice(start, end);
        return JSON.stringify(
          {
            tool_call_id: toolCallId,
            ...(view === "arguments" ? { view } : {}),
            source,
            chunk_index: chunkIndex,
            total_chunks: totalChunks,
            chunk_length: chunk.length,
            total_length: totalLength,
            content: chunk,
          },
          null,
          2,
        );
      }

      return JSON.stringify(
        {
          tool_call_id: toolCallId,
          source,
          total_length: totalLength,
          content,
        },
        null,
        2,
      );
    },
  });
}
