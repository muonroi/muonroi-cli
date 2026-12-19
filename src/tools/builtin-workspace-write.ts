/**
 * One job: the workspace write tools — write_file and edit_file, inside the
 * worker write scope, feeding the git-safety write ledger.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import type { BuiltinToolContext } from "./builtin-context.js";
import { truncateOutput } from "./builtin-output.js";
import { editFile, writeFile } from "./file.js";
import { noteFileWrites } from "./git-safety.js";

export function buildWriteFileTool(ctx: BuiltinToolContext): Tool {
  const { bash, opts, boundWriteScope, fileTracker, gitSafetyKey } = ctx;
  // write_file
  return dynamicTool({
    description:
      "Create a new file or overwrite an existing file with full content. SAFETY: overwriting requires read_file on the current content in this tool run. Earlier-turn reads may not be retained after the tool run restarts; read again if requested. New-file creation does not require a prior read.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path to the file to write" },
        content: { type: "string", description: "Full file content to write" },
      },
      required: ["file_path", "content"],
    }),
    execute: async (input: any) => {
      if (!input?.file_path?.trim() || input.content === undefined || input.content === null) {
        return {
          success: false,
          output:
            'BLOCKED (empty-write_file): write_file requires non-empty "file_path" and "content". ' +
            'Example: {"file_path":"src/foo.ts","content":"export const x = 1;\\n"}',
        };
      }
      const scope = boundWriteScope;
      const apply = (current = scope) => writeFile(input.file_path, input.content, bash.getCwd(), fileTracker, current);
      const result = opts?.runScopedWrite ? await opts.runScopedWrite(apply) : await apply();
      if (result.success) noteFileWrites(gitSafetyKey, fileTracker.writtenPaths());
      return {
        success: result.success,
        output: truncateOutput(result.output ?? ""),
        diff: result.diff,
        lspDiagnostics: result.lspDiagnostics,
        ...(result.qualityWarnings?.length ? { qualityWarnings: result.qualityWarnings } : {}),
        ...(result.writeScopeVersion !== undefined ? { writeScopeVersion: result.writeScopeVersion } : {}),
      };
    },
  });
}

export function buildEditFileTool(ctx: BuiltinToolContext): Tool {
  const { bash, opts, boundWriteScope, fileTracker, gitSafetyKey } = ctx;
  // edit_file
  return dynamicTool({
    description:
      "Replace a unique string in a file with new content. Set dry_run=true to preview the validated diff without writing or updating the commit ledger; applying revalidates the same guards. The old_string must appear exactly once. MANDATORY: read_file must load current content in this tool run. Earlier-turn reads may require refreshing. Batch reads when editing multiple files. Re-read if the file changed on disk.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path to the file to edit" },
        old_string: { type: "string", description: "The exact string to find (must be unique)" },
        new_string: { type: "string", description: "The replacement string" },
        dry_run: {
          type: "boolean",
          description: "Preview only; no file write, commit-ledger update or LSP synchronization.",
        },
      },
      required: ["file_path", "old_string", "new_string"],
    }),
    execute: async (input: any) => {
      if (
        !input?.file_path?.trim() ||
        input.old_string === undefined ||
        input.old_string === null ||
        input.new_string === undefined ||
        input.new_string === null
      ) {
        return {
          success: false,
          output:
            "BLOCKED (empty-edit_file): edit_file requires file_path, old_string, and new_string. " +
            'Example: {"file_path":"src/foo.ts","old_string":"a","new_string":"b"}',
        };
      }
      if (input.dry_run !== undefined && typeof input.dry_run !== "boolean")
        return { success: false, output: "dry_run must be a boolean." };
      const scope = boundWriteScope;
      const apply = (current = scope) =>
        editFile(
          input.file_path,
          input.old_string,
          input.new_string,
          bash.getCwd(),
          fileTracker,
          input.dry_run === true,
          current,
        );
      const result = opts?.runScopedWrite ? await opts.runScopedWrite(apply) : await apply();
      if (result.success && !result.preview) noteFileWrites(gitSafetyKey, fileTracker.writtenPaths());
      return {
        success: result.success,
        output: truncateOutput(result.output ?? ""),
        diff: result.diff,
        lspDiagnostics: result.lspDiagnostics,
        ...(result.qualityWarnings?.length ? { qualityWarnings: result.qualityWarnings } : {}),
        ...(result.preview ? { preview: true } : {}),
        ...(result.writeScopeVersion !== undefined ? { writeScopeVersion: result.writeScopeVersion } : {}),
      };
    },
  });
}
