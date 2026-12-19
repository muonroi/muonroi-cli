/**
 * One job: the workspace read tools — read_file (records reads in the
 * registry's file tracker) and grep.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import type { BuiltinToolContext } from "./builtin-context.js";
import { formatResult, MAX_TOOL_OUTPUT_CHARS } from "./builtin-output.js";
import { readFiles } from "./file.js";
import { executeGrep } from "./grep.js";

export function buildReadFileTool(ctx: BuiltinToolContext): Tool {
  const { bash, opts, fileTracker } = ctx;
  // read_file
  return dynamicTool({
    description:
      "Read file sections: file_path with start_line/end_line, or file_paths (strings or {file_path,start_line,end_line}) for several files in one call.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        file_path: { type: "string" },
        file_paths: {
          type: "array",
          maxItems: 20,
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  file_path: { type: "string" },
                  start_line: { type: "integer", minimum: 1 },
                  end_line: { type: "integer", minimum: 1 },
                },
                required: ["file_path"],
                additionalProperties: false,
              },
            ],
          },
          description: "Several files in one call.",
        },
        start_line: { type: "number", description: "1-based; file_path only." },
        end_line: { type: "number", description: "1-based; file_path only." },
        max_chars: {
          type: "integer",
          minimum: 256,
          maximum: MAX_TOOL_OUTPUT_CHARS,
          description: "Total excerpt budget across paths.",
        },
      },
    }),
    execute: async (input: any) => {
      const batch = Array.isArray(input.file_paths) && input.file_paths.length > 0 ? input.file_paths : [];
      const outlineLargeReads = opts?.executionRole === "worker";
      if (batch.length > 20) return "ERROR: At most 20 files per read; split this request into explicit batches.";
      const budget = input.max_chars ?? MAX_TOOL_OUTPUT_CHARS;
      if (!Number.isSafeInteger(budget) || budget < 256 || budget > MAX_TOOL_OUTPUT_CHARS)
        return `ERROR: max_chars must be an integer from 256 to ${MAX_TOOL_OUTPUT_CHARS}.`;
      if (batch.length > 1 || (batch.length === 1 && typeof batch[0] === "object")) {
        // Per-file fair-share of the output cap so the concatenated result
        // stays under MAX_TOOL_OUTPUT_CHARS and every file survives (no silent
        // head/tail drop of whole files). Floor keeps each file legible.
        if (budget < batch.length * 512)
          return "ERROR: max_chars must allow at least 512 characters per batch file; narrow the batch or increase the budget.";
        const perFileCap = Math.max(256, Math.floor(budget / batch.length) - 256);
        return formatResult(readFiles(batch, bash.getCwd(), fileTracker, perFileCap, outlineLargeReads));
      }
      const single = batch.length === 1 ? batch[0] : input.file_path;
      const result = readFiles(
        [{ file_path: single, start_line: input.start_line, end_line: input.end_line }],
        bash.getCwd(),
        fileTracker,
        Math.max(1, budget - 256),
        outlineLargeReads,
      );
      return formatResult(result);
    },
  });
}

export function buildGrepTool(ctx: BuiltinToolContext): Tool {
  const { bash } = ctx;
  // grep
  return dynamicTool({
    description: "Regex content search (ripgrep); returns matching lines with file paths and line numbers.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex" },
        path: { type: "string", description: "File or directory" },
        include: { type: "string", description: "Glob filter, e.g. '*.ts'" },
      },
      required: ["pattern"],
    }),
    execute: async (input: any) => {
      const result = await executeGrep(
        { pattern: input.pattern, path: input.path, include: input.include },
        bash.getCwd(),
      );
      return formatResult(result);
    },
  });
}
