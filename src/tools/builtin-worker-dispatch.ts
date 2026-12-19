/**
 * One job: the worker dispatch tools — task (native worker, background in the
 * TUI) and delegate (read-only background research), with the orchestrator's
 * endTurn flag.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { workerModelIdSchema } from "../orchestrator/orchestration-policy.js";
import { assembleWorkerPrompt, WORKER_BRIEF_SCHEMA } from "../orchestrator/worker-brief.js";
import { isTuiActive } from "../utils/logger.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { formatResult } from "./builtin-output.js";
import type { ToolRegistryOpts } from "./builtin-types.js";

/**
 * Orchestrator-only dispatch flag (S1b, ruling R30): the host ends the turn
 * after the step without another model call only when the model asks for it
 * here — it cannot infer "finished" from the step (tool-engine dynamicStopWhen,
 * orchestrator/dispatch-only-turn.ts).
 */
const END_TURN_SCHEMA = {
  type: "boolean",
  description:
    "Set true only when this background dispatch is your last action this turn and you have already written your user-facing update in this same step; the host then ends the turn without another call. Omit otherwise.",
} as const;

export function buildTaskTool(
  ctx: BuiltinToolContext,
  runTaskFn: ToolRegistryOpts["runTask"],
  runDelegationFn: ToolRegistryOpts["runDelegation"],
): Tool {
  const { mode, opts } = ctx;
  const task = dynamicTool({
    description:
      "Launch a native worker for implementation, commands or verification. In the interactive TUI it runs in the background and returns a launch receipt; you are woken with the result. background=false waits. Use delegate for read-only research.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "general, explore, verify, computer or custom",
        },
        description: { type: "string", description: "Short task title" },
        brief: WORKER_BRIEF_SCHEMA,
        prompt: {
          type: "string",
          description: "Required without brief, else appended.",
        },
        modelId: workerModelIdSchema(opts?.workerModelIds),
        reasoningEffort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
        },
        reviewOf: {
          type: "object",
          properties: { jobId: { type: "string" }, resultVersion: { type: "string" } },
          required: ["jobId", "resultVersion"],
          additionalProperties: false,
          description:
            "Saved result to verify; read_file/grep/lsp_query/verification_run only. For commands dispatch agent=verify WITHOUT reviewOf first.",
        },
        allowedMcpTools: {
          type: "array",
          items: { type: "string" },
          description: "Exact grants from worker_capabilities.",
        },
        cwd: {
          type: "string",
          description: "Workspace (default: shell cwd).",
        },
        writeScope: {
          type: "array",
          maxItems: 64,
          items: { type: "string" },
          description: "Writable paths under cwd (dirs end '/'); [] = none.",
        },
        sharedExecution: {
          type: "boolean",
          description: "Unscoped shell (build, test, git).",
        },
        background: {
          type: "boolean",
          description: "false waits (default true in TUI).",
        },
        maxToolRounds: {
          type: "number",
          description: "Default 60.",
        },
        ...(opts?.executionRole === "orchestrator" && opts.hasWakePoll === true ? { endTurn: END_TURN_SCHEMA } : {}),
      },
      required: ["agent", "description", ...(opts?.executionRole === "orchestrator" ? ["modelId"] : [])],
      // assembleWorkerPrompt checks brief/prompt at execution time for tool schema compatibility.
    }),
    toModelOutput: ({ output }) => {
      if (output && typeof output === "object" && "error" in output) {
        return { type: "error-text", value: String(output.error) };
      }
      return { type: "text", value: String(output) };
    },
    execute: async (input: any) => {
      if (mode !== "agent" && input.agent !== "explore") {
        return "worker_role_refused: ask/plan mode permits read-only explore workers only. Switch to agent mode for implementation.";
      }
      const assembled = assembleWorkerPrompt(input);
      if ("error" in assembled) return assembled.error;
      // Research retains the read-only delegate route. Native task workers
      // use their own launch contract rather than widening delegate access.
      const isLongResearch = input.agent === "explore";

      const useBackgroundResearch =
        input.background !== false &&
        isLongResearch &&
        runDelegationFn &&
        (opts?.executionRole !== "orchestrator" || isTuiActive() || input.background === true);
      const executor = useBackgroundResearch ? runDelegationFn : runTaskFn;

      if (!executor) {
        return { success: false, error: "No delegation executor available." };
      }

      const result = await executor({
        agent: input.agent,
        description: input.description,
        prompt: assembled.prompt,
        reviewOf: input.reviewOf,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        allowedMcpTools: input.allowedMcpTools,
        ...(input.writeScope !== undefined ? { writeScope: input.writeScope } : {}),
        ...(input.sharedExecution === true ? { sharedExecution: true } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        maxToolRounds: input.maxToolRounds,
        ...(input.background !== undefined
          ? { background: input.background }
          : isTuiActive()
            ? { background: true }
            : {}),
      });
      const output = formatResult(result);
      return result.success ? output : { success: false, error: output };
    },
  });
  return { ...task, strict: false };
}

export function buildDelegateTool(
  ctx: BuiltinToolContext,
  runDelegation: NonNullable<ToolRegistryOpts["runDelegation"]>,
): Tool {
  const { opts } = ctx;
  return dynamicTool({
    description:
      "Launch a read-only background research worker (usually 'explore') in a separate process; you keep working and are woken with its result. Preferred over task for exploration.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        agent: { type: "string" },
        description: { type: "string" },
        brief: WORKER_BRIEF_SCHEMA,
        prompt: { type: "string", description: "Required without brief." },
        cwd: { type: "string" },
        modelId: workerModelIdSchema(opts?.workerModelIds),
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "xhigh"] },
        allowedMcpTools: {
          type: "array",
          items: { type: "string" },
        },
        maxToolRounds: { type: "number" },
        ...(opts?.executionRole === "orchestrator" && opts.hasWakePoll === true ? { endTurn: END_TURN_SCHEMA } : {}),
      },
      required: ["agent", "description", ...(opts?.executionRole === "orchestrator" ? ["modelId"] : [])],
      // assembleWorkerPrompt checks brief/prompt at execution time for tool schema compatibility.
    }),
    execute: async (input: any) => {
      const assembled = assembleWorkerPrompt(input);
      if ("error" in assembled) return assembled.error;
      const result = await runDelegation({
        agent: input.agent,
        description: input.description,
        prompt: assembled.prompt,
        cwd: input.cwd,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        allowedMcpTools: input.allowedMcpTools,
        maxToolRounds: input.maxToolRounds,
      });
      return formatResult(result);
    },
  });
}
