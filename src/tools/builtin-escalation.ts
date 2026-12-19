/**
 * One job: tools that escalate beyond the agent — convene_council (durable
 * background council, or the queued in-turn council) and ask_user (block on
 * the human's answer).
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { type AskUserOption, askUserVisibleText, resolveAskUserJobReferences } from "../orchestrator/ask-user.js";
import { requestCouncilConvene } from "../orchestrator/council-request.js";
import { findInternalId } from "../orchestrator/internal-ids.js";
import type { BuiltinToolContext } from "./builtin-context.js";
import { formatResult } from "./builtin-output.js";
import type { ToolRegistryOpts } from "./builtin-types.js";

export function buildBackgroundCouncilTool(opts: ToolRegistryOpts): Tool {
  return dynamicTool({
    description:
      "Launch a durable background council. Supply topic, reason, bounded context and outputContract. Returns a job receipt immediately; read the result with delegation_read.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        topic: { type: "string" },
        reason: { type: "string" },
        context: { type: "string" },
        outputContract: { type: "string" },
      },
      required: ["topic", "reason", "context", "outputContract"],
      additionalProperties: false,
    }),
    execute: async (input: any) => formatResult(await opts.startCouncil!(input)),
  });
}

export function buildQueuedCouncilTool(): Tool {
  return dynamicTool({
    description:
      "Convene the multi-model council to debate THIS request. Use ONLY when the task has genuinely conflicting design tradeoffs, needs a cross-provider/second-opinion review, or is a high-stakes architecture/analysis decision where a single model's view is insufficient. It runs a real multi-role debate across several models and returns a synthesized conclusion AS THIS TOOL'S RESULT. Do NOT use it for routine or low-ambiguity work — it is expensive. After calling, read the returned conclusion and continue; nothing is auto-decided for you.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Why this task needs a multi-model debate (the specific tradeoff or decision at stake).",
        },
      },
    }),
    execute: async (input: unknown, execOpts?: { toolCallId?: string }) => {
      const reason =
        input && typeof input === "object" && typeof (input as { reason?: unknown }).reason === "string"
          ? (input as { reason: string }).reason
          : null;
      requestCouncilConvene(reason, execOpts?.toolCallId ?? null);
      return formatResult({
        success: true,
        output:
          "Council convening — the multi-model debate runs now and its conclusion replaces this result before your next step. Read the conclusion, then continue.",
      });
    },
  });
}

export function buildAskUserTool(ctx: BuiltinToolContext, askUser: NonNullable<ToolRegistryOpts["askUser"]>): Tool {
  const { opts } = ctx;
  return dynamicTool({
    description:
      "Ask the human user a question; their answer is this tool's result. Use for a decision, confirmation or missing detail only the user can give, or when exploration has no clear next step. Supply `question` and optional `options` (omit for free text). Blocks until the user responds.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The exact question to put to the user.",
        },
        context: {
          type: "string",
          description: "Short context shown under the question.",
        },
        options: {
          type: "array",
          description: "Choices to pick from; omit for free text.",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              description: { type: "string" },
              value: { type: "string", description: "Returned when picked (default: label)." },
            },
            required: ["label"],
          },
        },
        defaultIndex: {
          type: "number",
          description: "Pre-selected option index (default 0).",
        },
      },
      required: ["question"],
    }),
    execute: async (input: unknown) => {
      const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const question = typeof obj.question === "string" ? obj.question : "";
      if (question.trim().length === 0) {
        return formatResult({
          success: false,
          output: "ask_user requires a non-empty `question`.",
        });
      }
      const rawOptions = Array.isArray(obj.options) ? obj.options : [];
      const options: AskUserOption[] = rawOptions
        .filter((o): o is Record<string, unknown> => !!o && typeof o === "object")
        .map((o) => ({
          label: typeof o.label === "string" ? o.label : String(o.label ?? ""),
          description: typeof o.description === "string" ? o.description : undefined,
          value: typeof o.value === "string" ? o.value : undefined,
        }))
        .filter((o) => o.label.length > 0);
      const info = await resolveAskUserJobReferences(
        {
          question,
          context: typeof obj.context === "string" ? obj.context : undefined,
          options: options.length > 0 ? options : undefined,
          defaultIndex: typeof obj.defaultIndex === "number" ? obj.defaultIndex : undefined,
        },
        opts?.resolveAskUserJobTitle,
      );
      // Unknown IDs, hashes and other internal fields still cannot reach the card.
      const internalId = findInternalId(askUserVisibleText(info));
      if (internalId)
        return formatResult({
          success: false,
          output: `ask_user_refused: the question contains the internal identifier "${internalId}". The user cannot act on jobIds, resultVersions, toolCallIds or messageIds: describe the work in user terms (its title or outcome), and look IDs up yourself with delegation_list or retrieve_tool_result({view:"index"}). No question was shown.`,
        });
      const answer = await askUser(info);
      return formatResult({ success: true, output: answer });
    },
  });
}
