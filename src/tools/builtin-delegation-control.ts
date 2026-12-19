/**
 * One job: the channels between a main and its workers — worker_message (worker
 * to main), consult_parent_session, and delegation_send / read / accept / list /
 * kill (main to its jobs). Each forwards to the host callback it was built with.
 */

import { dynamicTool, jsonSchema, type Tool } from "ai";
import { formatResult } from "./builtin-output.js";
import type { ToolRegistryOpts } from "./builtin-types.js";

export function buildWorkerMessageTool(opts: ToolRegistryOpts): Tool {
  return dynamicTool({
    description:
      "Send progress or a question to your owning main. A question waits for an exact correlated reply by default; progress returns immediately. If you are blocked, need a decision, input or permission, use kind=question — progress is informational and may not be read immediately. No recipient or permission changes. This does not accept or verify work.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["progress", "question"] },
        message: { type: "string", minLength: 1, maxLength: 8000 },
        waitForReply: {
          type: "boolean",
          description: "Questions only; default true. Host waits with a finite deadline, without model polling.",
        },
        timeoutMs: { type: "integer", minimum: 1, maximum: 300000 },
      },
      required: ["kind", "message"],
      additionalProperties: false,
    }),
    execute: async (input: any, context: any) =>
      formatResult(
        await opts.workerMessage!(
          input.kind,
          input.message,
          context?.toolCallId ?? "",
          input.waitForReply !== false,
          input.timeoutMs ?? 300000,
          context?.abortSignal,
        ),
      ),
  });
}

export function buildConsultParentSessionTool(
  consultParentSession: NonNullable<ToolRegistryOpts["consultParentSession"]>,
): Tool {
  return dynamicTool({
    description:
      "Consult the parent session for supervision or guidance when stuck, when needing clarification on the overall goal, or when encountering critical errors. ONLY available in sub-sessions.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The specific question or issue you need the parent session to advise on.",
        },
      },
      required: ["question"],
    }),
    execute: async (input: any) => {
      const result = await consultParentSession(input.question);
      return result;
    },
  });
}

export function buildDelegationSendTool(opts: ToolRegistryOpts): Tool {
  return dynamicTool({
    description:
      "Message an owned running worker: an instruction, or with replyTo (its messageId) the answer to its pending question. writeScope replaces a scoped worker's write paths.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        id: { type: "string" },
        message: { type: "string", minLength: 1, maxLength: 8000 },
        writeScope: {
          type: "array",
          maxItems: 64,
          items: { type: "string" },
          description: "[] revokes writes.",
        },
        replyTo: { type: "string" },
      },
      required: ["id", "message"],
      additionalProperties: false,
    }),
    execute: async (input: any, context: any) =>
      formatResult(
        await opts.sendDelegation!(
          input.id,
          input.message,
          input.replyTo,
          context?.toolCallId ?? "",
          context?.abortSignal,
          ...(input.writeScope !== undefined ? [input.writeScope] : []),
        ),
      ),
  });
}

export function buildDelegationReadTool(readDelegation: NonNullable<ToolRegistryOpts["readDelegation"]>): Tool {
  return dynamicTool({
    description:
      "Read a finished background job: rest of a partial result (offset/maxChars), a failed/plan-review result, a tool artifact (toolCallId + resultVersion) or council file (report:<file>).",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        id: { type: "string" },
        toolCallId: { type: "string", description: "Or report:<file>." },
        resultVersion: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        maxChars: { type: "integer", minimum: 256, maximum: 24000 },
      },
      required: ["id"],
    }),
    execute: async (input: any) => {
      // Without toolCallId, offset/maxChars page the saved result itself
      // (they were silently ignored before: session 4edc02516a92 asked for
      // maxChars=3000 and received 9-11k chars).
      const paged = input.offset !== undefined || input.maxChars !== undefined;
      const result = await readDelegation(
        input.id,
        input.toolCallId || paged
          ? {
              ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
              resultVersion: input.resultVersion,
              offset: input.offset,
              maxChars: input.maxChars,
            }
          : undefined,
      );
      return formatResult(result);
    },
  });
}

export function buildDelegationAcceptTool(opts: ToolRegistryOpts): Tool {
  return dynamicTool({
    description:
      "Accept a saved worker deliverable after a distinct delivered reviewOf with strict JSON pass, matching host evidence and unchanged source. Documents may use read_file/grep inspection; runnable tests establish executed review.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        jobId: { type: "string" },
        resultVersion: { type: "string" },
        reviewJobId: { type: "string" },
        reviewResultVersion: { type: "string" },
      },
      required: ["jobId", "resultVersion", "reviewJobId", "reviewResultVersion"],
      additionalProperties: false,
    }),
    execute: async (input: any) => formatResult(await opts.acceptDelegation!(input)),
  });
}

export function buildDelegationListTool(listDelegations: NonNullable<ToolRegistryOpts["listDelegations"]>): Tool {
  return dynamicTool({
    description:
      "List background delegations with separately labelled execution, delivery and acknowledgement states. Complete execution can still have pending delivery or ACK; it does not mean a worker is running.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {},
    }),
    execute: async () => {
      const result = await listDelegations();
      return formatResult(result);
    },
  });
}

export function buildDelegationKillTool(killDelegation: NonNullable<ToolRegistryOpts["killDelegation"]>): Tool {
  return dynamicTool({
    description: "Terminate a running background delegation/subagent by ID.",
    inputSchema: jsonSchema({
      type: "object",
      properties: {
        id: { type: "string", description: "Delegation ID to terminate" },
      },
      required: ["id"],
    }),
    execute: async (input: any) => {
      const result = await killDelegation(input.id);
      return formatResult(result);
    },
  });
}
