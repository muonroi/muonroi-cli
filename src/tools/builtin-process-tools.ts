/**
 * One job: the background-process and bash-output tools — bash_output_get
 * (slice a cached run), process_logs, process_stop, process_list.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { type BashSliceMode, bashOutputNotFoundMessage, getBashRun, sliceBashOutput } from "./bash-output-cache.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { formatResult, truncateOutput } from "./builtin-output.js";

export function buildBashOutputGetTool(): Tool {
  // bash_output_get — re-query the cached full output of a previous bash run.
  // Designed to break the "re-run vitest with different pipe flags" loop by
  // letting the agent slice cached stdout/stderr instead.
  return dynamicTool({
    description:
      "Re-query the full (untruncated, ANSI-stripped) stdout+stderr of a previous bash run by run_id. " +
      "Use this INSTEAD of re-running the same command with different `| tail`, `| head`, `| grep`, or " +
      "`> file` flags. Modes: head/tail (first/last N lines), grep (regex filter), lines (range N-M).",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run ID from a previous bash result, e.g. 'bash-42'" },
        mode: { type: "string", enum: ["head", "tail", "grep", "lines", "full"] },
        lines: { type: "number", description: "Line count for head/tail (default 50)" },
        pattern: { type: "string", description: "Regex pattern for grep mode" },
        range: { type: "string", description: "Line range 'N-M' (1-based, inclusive) for lines mode" },
        case_insensitive: { type: "boolean", description: "Case-insensitive grep (default false)" },
      },
      required: ["run_id", "mode"],
    }),
    execute: async (input: any) => {
      const record = getBashRun(input.run_id);
      if (!record) {
        // Actionable recovery, not a dead end — see bashOutputNotFoundMessage.
        return truncateOutput(bashOutputNotFoundMessage(input.run_id));
      }
      const slice = sliceBashOutput(record, {
        mode: input.mode as BashSliceMode,
        lines: input.lines,
        pattern: input.pattern,
        range: input.range,
        caseInsensitive: input.case_insensitive,
      });
      if (!slice.ok) {
        return truncateOutput(`ERROR: ${slice.text}`);
      }
      const meta = `[${input.run_id} mode=${input.mode} total_lines=${slice.totalLines}${
        slice.matchedLines !== undefined ? ` matched=${slice.matchedLines}` : ""
      } exit=${record.exitCode ?? "?"}]`;
      return truncateOutput(`${meta}\n${slice.text}`);
    },
  });
}

export function buildProcessLogsTool(ctx: BuiltinToolContext): Tool {
  const { bash } = ctx;
  // process_logs
  return dynamicTool({
    description: "View recent output from a background process by ID.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        id: { type: "number", description: "Background process ID" },
        tail: { type: "number", description: "Number of lines to show (default: 50)" },
      },
      required: ["id"],
    }),
    execute: async (input: any) => {
      const result = await bash.getProcessLogs(input.id, input.tail);
      return formatResult(result);
    },
  });
}

export function buildProcessStopTool(ctx: BuiltinToolContext): Tool {
  const { bash } = ctx;
  // process_stop
  return dynamicTool({
    description:
      "Stop a background process owned by this tool instance. Use its native ID from process_list, not an OS PID.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        id: { type: "number", description: "Owned native background ID from process_list (not an OS PID)" },
      },
      required: ["id"],
    }),
    execute: async (input: any) => {
      const result = await bash.stopProcess(input.id);
      return formatResult(result);
    },
  });
}

export function buildProcessListTool(ctx: BuiltinToolContext): Tool {
  const { bash } = ctx;
  // process_list
  return dynamicTool({
    description: "List all background processes with status and uptime.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {},
    }),
    execute: async () => {
      const result = bash.listProcesses();
      return formatResult(result);
    },
  });
}
