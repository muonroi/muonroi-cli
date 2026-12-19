/**
 * One job: tools that steer the current turn rather than the workspace —
 * compact (proactive compaction), read_pil_context, todo_write (the task
 * panel) and enter_ideal (hand off to the /ideal loop after this turn).
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { requestProactiveCompact } from "../orchestrator/compact-request.js";
import { formatResult } from "./builtin-output.js";
import type { ToolRegistryOpts } from "./builtin-types.js";

export function buildCompactTool(): Tool {
  // compact — agent-initiated proactive context compaction. The model calls
  // this to shed accumulated tool/conversation history mid-task (freeing
  // context + resetting tool-call bloat) BEFORE it hits a tool-round limit,
  // so a long task never gets interrupted. The request is queued here and
  // consumed by the tool-engine's prepareStep boundary, which forces a
  // compaction pass before the next LLM step, then the turn continues. A
  // decisions/facts snapshot is preserved and high-value tool results stay
  // rehydratable via ee_query "tool-artifact id=…". This is the proactive
  // counterpart to the reactive tool-limit auto-recover.
  return dynamicTool({
    description:
      "Compress this turn's older history, keeping decisions, and continue the task. Elided tool evidence stays retrievable via retrieve_tool_result.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        focus: {
          type: "string",
          description: "What to preserve, e.g. the current sub-task.",
        },
      },
    }),
    execute: async (input: any) => {
      requestProactiveCompact(typeof input?.focus === "string" ? input.focus : null);
      return formatResult({
        success: true,
        output:
          'Context compaction scheduled. Continue the task; retrieve elided evidence with retrieve_tool_result and the complete original tool_call_id (never shorten it). If the ID is unknown, call retrieve_tool_result({view:"index",query:"relevant path, tool name or ID fragment"}) to discover local references. An exact-ID miss is not proof of cache loss. EE is not required. Report evidence still unavailable after local discovery explicitly.',
      });
    },
  });
}

export function buildReadPilContextTool(opts: ToolRegistryOpts): Tool {
  return dynamicTool({
    description:
      "Read optional PIL information prepared in the background for this turn; returns immediately with available, pending or unavailable status.",
    inputSchema: jsonSchema({ type: "object", properties: {} }),
    execute: async () => formatResult(opts.readPilContext!()),
  });
}

export function buildEnterIdealTool(enterIdeal: NonNullable<ToolRegistryOpts["enterIdeal"]>): Tool {
  return dynamicTool({
    description:
      "Enter /ideal product-loop mode to plan+build the given idea; inherits the current conversation as context. " +
      "Use when the user has agreed to start building what was discussed. Records the request and hands off to the " +
      "product loop after this turn — do not call other tools expecting to continue the current turn afterward.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        idea: {
          type: "string",
          description: "The consolidated goal to build, phrased as a concrete product/feature request.",
        },
      },
      required: ["idea"],
    }),
    execute: async (input: any) => {
      const idea = typeof input?.idea === "string" ? input.idea.trim() : "";
      if (!idea) {
        return "ERROR: enter_ideal requires a non-empty `idea` describing what to build.";
      }
      enterIdeal(idea);
      return `Entering /ideal to build: ${idea}`;
    },
  });
}

export function buildTodoWriteTool(): Tool {
  // todo_write — Claude-Code-style task list. Each call REPLACES the agent's
  // current todo snapshot; the orchestrator post-processes this tool's args
  // into a task_list_update StreamChunk that the UI renders as a sticky
  // checklist panel. Status flow: pending → in_progress → completed; only
  // ONE item should be in_progress at a time. Use this when the user asks
  // for a multi-step task (≥3 distinct steps) so progress is visible.
  return dynamicTool({
    description:
      "Write the full todo list (replaces the previous list) for requests with 3+ steps; one item in_progress at a time.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              subject: { type: "string" },
              activeForm: { type: "string", description: "Present-continuous form, e.g. 'Reading files'." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"],
              },
            },
            required: ["id", "subject", "status"],
          },
        },
      },
      required: ["todos"],
    }),
    execute: async (input: any) => {
      const todos: Array<{ id?: unknown; subject?: unknown; activeForm?: unknown; status?: unknown }> = Array.isArray(
        input?.todos,
      )
        ? input.todos
        : [];
      const counts = { completed: 0, inProgress: 0, pending: 0, total: todos.length };
      for (const t of todos) {
        if (t.status === "completed") counts.completed++;
        else if (t.status === "in_progress") counts.inProgress++;
        else counts.pending++;
      }
      return `Tracking ${counts.total} todo${counts.total !== 1 ? "s" : ""}: ${counts.completed} done · ${counts.inProgress} in progress · ${counts.pending} queued.`;
    },
  });
}
